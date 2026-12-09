// LOCKED: false
import assert from 'node:assert/strict'
import { readEntryEvidence } from './inventory-evidence.js'
import { mkdir, rename, writeFile, unlink, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createRequire } from 'node:module'
const yamlStringify = createRequire(new URL('../../../../../05_-catalog-cli-feature-integration/dsh-med-catalog-cli/package.json', import.meta.url))('yaml').stringify as (value: unknown) => string
import { parseCatalogEntry, validateCatalogEntries } from '../../../../../../src/catalog/catalog.js'
import { buildEntryIndex, entryIndexJson, parseEntryIndex, type CatalogUnitEntry, type EntryIndex } from '../../../../../../src/entry/entry-index.js'
import { applyEntryQaPolicy, entryQaIdentity, parseEntryQaPolicy } from '../../../../../../src/entry/entry-qa-policy.js'
import { formalQaEvidenceIssue, verifiedFormalMcpToolName, type FormalQaEvidence } from '../../../../../../src/inventory/formal-apply-guard.js'
import { formalRuntimeObservations } from '../../../../../../src/inventory/formal-verification.js'
import { reviewedGeneratedMcpEntry } from '../../../../../../src/authoring/generated-mcp-binding.js'
import { buildLocalSearchIndex, checkLocalSearchIndex, writeLocalSearchIndex } from '../../../../../../src/search/local-search-index.js'
import { stableJson } from '../../../../../../src/shared/stable-json.js'
import { buildRevisionReview, revisionReviewJson } from '../../../../../../src/catalog/revision-review.js'
import { INTAKE_DECISIONS, INTAKE_LOCK, INTAKE_MARKER, assertIntakePath, assertNoIntakePublication, intakeChild, intakeHash, readIntakeFile, replaceIntakeEntries, withEntryWriterLock, withIntakeFileLock } from '../../../../../../src/entry/entry-intake-state.js'

export interface EntryIntakeWorkspace { catalogRoot: string; inventoryPath: string; evidenceRoot: string }
export interface IntakeArtifact { path: string; sha256: string }
export interface EntryIntakeItem { inventoryEntry: Record<string, unknown>; qa: IntakeArtifact; business: IntakeArtifact; review: IntakeArtifact }
export interface IntakeProductionEvidence { manifest: IntakeArtifact; artifacts: IntakeArtifact[]; selection?: IntakeArtifact }
export interface EntryIntakeRequest { schemaVersion: 1; requestId: string; producer: string; expectedBaselineDigest?: string; entries: EntryIntakeItem[]; catalogEntries: unknown[]; catalogFiles?: { path: string; artifact: IntakeArtifact }[]; production?: IntakeProductionEvidence }
export interface EntryIntakeChange { stableId: string; entryId?: string; operation: 'add' | 'update' | 'promote' | 'noop' | 'blocked'; reasons: string[] }
export interface EntryIntakePlan {
  schemaVersion: 1; planId: string; baselineDigest: string; requestDigest: string; request: EntryIntakeRequest
  ready: boolean; before: EntryIndex['counts']; after: EntryIndex['counts']; changes: EntryIntakeChange[]; outputs: { path: string; sha256: string }[]
}
export interface EntryIntakeReceipt { production?: IntakeProductionEvidence; schemaVersion: 1; producer: string; evidenceRoot: string; evidence: { stableId: string; qa: IntakeArtifact; business: IntakeArtifact; review: IntakeArtifact }[]; requestId: string; requestDigest: string; planId: string; baselineDigest: string; publishedDigest: string; changes: EntryIntakeChange[]; before: EntryIndex['counts']; after: EntryIndex['counts']; committedAt: string }
interface Prepared { plan: EntryIntakePlan; files: Map<string, Buffer>; originals: Map<string, Buffer | undefined> }
const TYPES = ['dsh-plugin', 'skill', 'mcp', 'cli'] as const
const SOURCE_FILE = 'entry-intake.sources.json'
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 数据：维护阶段事件；算法：输出结构化阶段日志，不记录请求正文或凭据。 */
export class my_logger {
  constructor(private readonly sink: (message: string) => void = message => process.stderr.write(message + '\n')) {}
  info(event: string, details: Record<string, unknown> = {}): void { this.sink(JSON.stringify({ component: 'entry-intake', event, ...details })) }
}
const logger = new my_logger()

/** 数据：未知 JSON；算法：在接口边界拒绝非对象及未声明字段。 */
function object(value: unknown, label: string, keys?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  if (keys && Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} contains unknown fields`)
  return value as Record<string, unknown>
}
/** 数据：未知标量；算法：约束为有界且无控制字符的非空文本。 */
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f]/.test(value)) throw new Error(`${label} must be nonempty text`)
  return value
}
/** 数据：未知证据引用；算法：验证相对路径和完整字节摘要。 */
function artifact(value: unknown): IntakeArtifact {
  const row = object(value, 'artifact', ['path', 'sha256'])
  const path = text(row.path, 'artifact.path'), sha256 = text(row.sha256, 'artifact.sha256')
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('artifact.sha256 is invalid')
  intakeChild('/evidence', path)
  return { path, sha256 }
}

/** 数据：原 04 Entry；算法：共用事实格式校验，不依赖或伪造 QA 引用。 */
export function parseInventoryEntry(value: unknown): Record<string, unknown> {
  const raw = object(value, 'inventoryEntry', ['id', 'stable_id', 'type', 'name', 'url', 'description', 'source', 'locator', 'license', 'interface', 'details', 'installation', 'security_review', 'evidence', 'collection'])
  for (const key of ['id', 'stable_id', 'type', 'name', 'url', 'description', 'source', 'locator', 'license', 'interface', 'details', 'installation', 'security_review', 'evidence', 'collection']) if (!(key in raw)) throw new Error(`Inventory Entry is missing ${key}`)
  readEntryEvidence(raw)
  for (const key of ['locator', 'license', 'interface', 'details', 'installation', 'security_review', 'collection']) object(raw[key], `inventoryEntry.${key}`)
  text(object(raw.installation, 'installation').group_id, 'installation.group_id')
  const stable = text(raw.stable_id, 'stable_id'), source = object(raw.source, 'source')
  if (!stable.startsWith('entry:')) throw new Error('Duplicate or invalid stable_id')
  if (!/^[a-f0-9]{40}$/.test(String(source.revision))) throw new Error('Entry source must have a full immutable revision')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(source.repository))) throw new Error('Entry source must be owner/repository')
  if (!['dsh-plugin', 'skill', 'mcp-tool', 'cli'].includes(String(raw.type))) throw new Error('Unsupported Inventory Entry type')
  if ('trust' in raw) throw new Error('Inventory cannot declare trust')
  text(raw.name, 'Entry name')
  return structuredClone(raw)
}

/** 数据：补录请求；算法：约束批次、稳定身份、固定版本和证据引用，不接受 trust 等旁路字段。 */
export function parseEntryIntakeRequest(value: unknown): EntryIntakeRequest {
  const row = object(value, 'intake request', ['_locked', 'schemaVersion', 'requestId', 'producer', 'expectedBaselineDigest', 'entries', 'catalogEntries', 'catalogFiles', 'production'])
  if (row._locked !== undefined && row._locked !== false) throw new Error('Invalid intake request lock metadata')
  if (row.schemaVersion !== 1 || !idPattern.test(text(row.requestId, 'requestId'))) throw new Error('Unsupported intake request identity')
  text(row.producer, 'producer')
  if (row.expectedBaselineDigest !== undefined && !/^[a-f0-9]{64}$/.test(String(row.expectedBaselineDigest))) throw new Error('Invalid expectedBaselineDigest')
  if (!Array.isArray(row.entries) || !row.entries.length || row.entries.length > 500) throw new Error('Intake requires 1..500 entries')
  if (row.catalogEntries !== undefined && (!Array.isArray(row.catalogEntries) || row.catalogEntries.length > 500)) throw new Error('Invalid catalogEntries')
  if (row.catalogFiles !== undefined && (!Array.isArray(row.catalogFiles) || row.catalogFiles.length > 500)) throw new Error('Invalid catalogFiles')
  const catalogFiles = ((row.catalogFiles ?? []) as unknown[]).map(value => {
    const item = object(value, 'catalog file', ['path', 'artifact'])
    const path = text(item.path, 'catalog file path')
    intakeChild('/locks', path)
    if (!path.endsWith('.package-lock.json')) throw new Error('Catalog files only accept reviewed npm package locks')
    return { path, artifact: artifact(item.artifact) }
  })
  if (new Set(catalogFiles.map(file => file.path)).size !== catalogFiles.length) throw new Error('Duplicate catalog file')
  let production: IntakeProductionEvidence | undefined
  if (row.production !== undefined) {
    const value = object(row.production, 'production evidence', ['manifest', 'artifacts', 'selection'])
    if (!Array.isArray(value.artifacts) || !value.artifacts.length || value.artifacts.length > 2000) throw new Error('Production requires 1..2000 artifact references')
    production = { manifest: artifact(value.manifest), artifacts: value.artifacts.map(artifact), ...(value.selection === undefined ? {} : { selection: artifact(value.selection) }) }
    if (new Set(production.artifacts.map(item => item.path)).size !== production.artifacts.length) throw new Error('Duplicate production artifact path')
    if (production.selection && !production.artifacts.some(item => item.path === production!.selection!.path && item.sha256 === production!.selection!.sha256)) throw new Error('Production selection must be among archived artifacts')
  }
  const seen = new Set<string>()
  const entries = row.entries.map(value => {
    const item = object(value, 'intake item', ['inventoryEntry', 'qa', 'business', 'review'])
    const raw = parseInventoryEntry(item.inventoryEntry)
    const stable = String(raw.stable_id)
    if (seen.has(stable)) throw new Error('Duplicate stable_id')
    seen.add(stable)
    return { inventoryEntry: structuredClone(raw), qa: artifact(item.qa), business: artifact(item.business), review: artifact(item.review) }
  })
  return { schemaVersion: 1, requestId: row.requestId as string, producer: row.producer as string,
    ...(row.expectedBaselineDigest === undefined ? {} : { expectedBaselineDigest: row.expectedBaselineDigest as string }),
    entries, catalogEntries: structuredClone((row.catalogEntries ?? []) as unknown[]), ...(catalogFiles.length ? { catalogFiles } : {}), ...(production ? { production } : {}) }
}

/** 数据：活动工作区；算法：固定发布路径，拒绝源码、证据与产品输出相互覆盖。 */
async function workspacePaths(workspace: EntryIntakeWorkspace): Promise<EntryIntakeWorkspace> {
  const result = { catalogRoot: resolve(workspace.catalogRoot), inventoryPath: resolve(workspace.inventoryPath), evidenceRoot: resolve(workspace.evidenceRoot) }
  for (const path of Object.values(result)) await assertIntakePath(path)
  if (!/\.json(?:\.gz)?$/.test(result.inventoryPath) || result.inventoryPath.startsWith(result.catalogRoot + '/')) throw new Error('inventoryPath must be the logical 04 JSON/gzip path outside the 05 checkout')
  return result
}
/** 数据：可序列化值；算法：生成原目录使用的确定性 JSON 字节。 */
function json(value: unknown): Buffer { return Buffer.from(stableJson(value)) }
/** 数据：逻辑 Inventory 路径；算法：定位同目录的持久补录来源。 */
function sourcePath(workspace: EntryIntakeWorkspace): string { return resolve(dirname(workspace.inventoryPath), SOURCE_FILE) }
/** 数据：工作区与请求 ID；算法：按摘要确定固定回执路径。 */
function receiptPath(workspace: EntryIntakeWorkspace, requestId: string): string { return resolve(workspace.catalogRoot, 'generated/entry-intake/receipts', intakeHash(requestId) + '.json') }

/** 数据：固定发布文件；算法：读入普通文件快照，并保留缺失状态用于完整回滚。 */
async function snapshot(workspace: EntryIntakeWorkspace, request?: EntryIntakeRequest): Promise<Map<string, Buffer | undefined>> {
  const files = new Map<string, Buffer | undefined>()
  const names = ['data/entry-index.json', 'data/catalog-index.json', 'data/candidates/index.json', 'data/entry-qa-policy.json', 'data/search-index.json', 'data/standardization/entries.jsonl', INTAKE_DECISIONS]
  for (const name of names) files.set(resolve(workspace.catalogRoot, name), await readIntakeFile(resolve(workspace.catalogRoot, name), name === INTAKE_DECISIONS))
  for (const name of ['data/candidates/revision-review.json', 'data/sources/revision-review-decisions.json']) files.set(resolve(workspace.catalogRoot, name), await readIntakeFile(resolve(workspace.catalogRoot, name), true))
  const catalog = JSON.parse(files.get(resolve(workspace.catalogRoot, 'data/catalog-index.json'))!.toString('utf8'))
  const lockPaths = new Set<string>((request?.catalogFiles ?? []).map(item => item.path))
  for (const raw of [...catalog.entries.map((row: { entry: unknown }) => row.entry), ...(request?.catalogEntries ?? [])]) {
    const target = parseCatalogEntry(raw)
    if (target.install.lockFile) lockPaths.add(target.install.lockFile)
  }
  for (const path of lockPaths) { const target = intakeChild(resolve(workspace.catalogRoot, 'data/locks'), path); files.set(target, await readIntakeFile(target, true)) }
  const plugins = resolve(workspace.catalogRoot, 'data/plugins')
  await assertIntakePath(plugins)
  for (const name of (await readdir(plugins)).sort()) if (/\.ya?ml$/.test(name)) files.set(intakeChild(plugins, name), await readIntakeFile(intakeChild(plugins, name)))
  for (const path of [workspace.inventoryPath, workspace.inventoryPath + '.part01', workspace.inventoryPath + '.part02', sourcePath(workspace)]) files.set(path, await readIntakeFile(path, true))
  if (!workspace.inventoryPath.endsWith('.gz') && (files.get(workspace.inventoryPath + '.part01') || files.get(workspace.inventoryPath + '.part02'))) throw new Error('Only gzip Inventories support byte parts')
  return files
}
/** 数据：工作区文件快照；算法：按路径排序并绑定全部内容摘要。 */
function baseline(files: Map<string, Buffer | undefined>, workspace: EntryIntakeWorkspace): string {
  return intakeHash(stableJson({ workspace, files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => [path, bytes === undefined ? null : intakeHash(bytes)]) }))
}

/** 数据：活动 Inventory 及来源增量；算法：按 stable_id 合并，同一 ID 不跨来源/版本覆盖，重算原有交接计数。 */
function mergeInventory(inventory: Record<string, unknown>, additions: Record<string, unknown>[]): Record<string, unknown> {
  if (inventory._locked === true) throw new Error('Current Inventory is locked')
  if (!['entry-inventory-v1', 'entry-inventory-demo-v0.14'].includes(String(inventory.schema_version)) || !Array.isArray(inventory.entries)) throw new Error('Intake requires an Entry Inventory')
  const byId = new Map<string, Record<string, unknown>>()
  for (const raw of inventory.entries) {
    const row = object(raw, 'Inventory entry'), stable = text(row.stable_id, 'Inventory stable_id')
    if (byId.has(stable)) throw new Error('Current Inventory has duplicate stable_id')
    byId.set(stable, row)
  }
  for (const row of additions) {
    const previous = byId.get(String(row.stable_id))
    if (previous && (stableJson(previous.source) !== stableJson(row.source) || previous.type !== row.type || previous.name !== row.name)) throw new Error(`Inventory identity conflict: ${row.stable_id}`)
    byId.set(String(row.stable_id), row)
  }
  const entries: Record<string, unknown>[] = [...byId.values()].map((row, id) => ({ ...row, id }))
  const count = (type: string) => entries.filter(row => row.type === type).length
  return { ...inventory, entries, counts: { ...object(inventory.counts ?? {}, 'counts'),
    entry_count: entries.length, repository_count: new Set(entries.map(row => String(object(row.source, 'source').repository).toLowerCase())).size,
    entries_by_type: Object.fromEntries(['dsh-plugin', 'skill', 'mcp-tool', 'cli'].map(type => [type, count(type)])),
    installation_group_count: new Set(entries.map(row => object(row.installation, 'installation').group_id)).size,
    mcp_provider_count: new Set(entries.filter(row => row.type === 'mcp-tool').map(row => object(row.installation, 'installation').group_id)).size,
    entries_with_url: entries.filter(row => Boolean(row.url)).length,
  } }
}
/** 数据：逻辑清单及分片；算法：核对完整传输形式后有界解压。 */
function readInventory(files: Map<string, Buffer | undefined>, workspace: EntryIntakeWorkspace): Record<string, unknown> {
  const direct = files.get(workspace.inventoryPath)
  const a = files.get(workspace.inventoryPath + '.part01'), b = files.get(workspace.inventoryPath + '.part02')
  if ((a === undefined) !== (b === undefined)) throw new Error('Inventory parts are incomplete')
  if (!direct && !a) throw new Error('Current Inventory is missing')
  const bytes = direct ?? Buffer.concat([a!, b!])
  if (direct && a && !direct.equals(Buffer.concat([a, b!]))) throw new Error('Inventory gzip and parts disagree')
  return object(JSON.parse((workspace.inventoryPath.endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: 512 * 1024 * 1024 }) : bytes).toString('utf8')), 'Inventory')
}

/** 数据：证据文件引用；算法：从配置的证据根读取实际文件，并核对内容摘要。 */
async function evidence(reference: IntakeArtifact, workspace: EntryIntakeWorkspace): Promise<Record<string, unknown>> {
  const bytes = (await readIntakeFile(intakeChild(workspace.evidenceRoot, reference.path), false, 64 * 1024 * 1024))!
  if (intakeHash(bytes) !== reference.sha256) throw new Error(`Evidence checksum mismatch: ${reference.path}`)
  return object(JSON.parse(bytes.toString('utf8')), 'evidence')
}

/** 数据：同一固定来源的旧/新安装定义与本批条目；算法：仅允许有逐工具证据的补充，安装路线变化须重验受影响的Formal。 */
function validateCatalogUpdate(previous: unknown, next: unknown, request: EntryIntakeRequest, index: EntryIndex): void {
  const before = object(previous, 'previous catalog'), after = object(next, 'updated catalog')
  const oldTarget = parseCatalogEntry(before), target = parseCatalogEntry(after)
  const core = ({ install: _install, verification: _verification, ...rest }: Record<string, unknown>) => rest
  if (target.type !== 'mcp' || oldTarget.id !== target.id || stableJson(core(before)) !== stableJson(core(after))) {
    throw new Error('Catalog update must retain the same MCP identity and immutable source')
  }
  if (!target.verification.runtimeTested || !target.verification.runtimeToolNames?.length) throw new Error('Catalog update requires explicit runtime-tested tools')
  const selected = new Set(request.entries.filter(item => {
    const source = object(item.inventoryEntry.source, 'source')
    return item.inventoryEntry.type === 'mcp-tool' && `https://github.com/${String(source.repository).toLowerCase()}` === target.source.repository.toLowerCase()
      && source.revision === target.source.revision
  }).map(item => String(item.inventoryEntry.name)))
  const retained = new Set(oldTarget.verification.runtimeToolNames ?? [])
  if ([...retained].some(name => !target.verification.runtimeToolNames!.includes(name))
    || target.verification.runtimeToolNames.some(name => !retained.has(name) && !selected.has(name))) {
    throw new Error('Catalog update may only add tools covered by this intake request and must retain existing tools')
  }
  const oldVerification = object(before.verification, 'previous verification'), newVerification = object(after.verification, 'updated verification')
  const oldAliases = oldTarget.verification.runtimeToolAliases ?? {}, aliases = target.verification.runtimeToolAliases ?? {}
  if (String(newVerification.checked_at) < String(oldVerification.checked_at)
    || Object.entries(oldAliases).some(([name, exposed]) => aliases[name] !== exposed)
    || Object.keys(aliases).some(name => !(name in oldAliases) && !selected.has(name))
    || ((oldVerification.tested_platforms ?? []) as unknown[]).some(item => !(newVerification.tested_platforms as unknown[]).includes(item))
    || (oldVerification.evidence as unknown[]).some(item => !(newVerification.evidence as unknown[]).includes(item))) {
    throw new Error('Catalog update must retain prior evidence, platforms, aliases and verification chronology')
  }
  if (stableJson(before.install) !== stableJson(after.install)) {
    const affected = index.entries.filter(entry => entry.trust === 'formal' && entry.type === target.type
      && entry.source.repository.toLowerCase() === target.source.repository.toLowerCase())
    if (affected.some(entry => entry.source.revision !== target.source.revision || !selected.has(entry.sourceName ?? entry.name))) {
      throw new Error('Changing an install target requires fresh intake evidence for every affected Formal entry')
    }
  }
}

/** 数据：原始稳定ID、旧产品与新投影；算法：只对同一Python MCP的历史pypi命名保留原身份，其他来源冲突仍拒绝。 */
export function retainLegacyPythonMcpIdentity(stableId: string, previous: CatalogUnitEntry | undefined, projected: CatalogUnitEntry): CatalogUnitEntry {
  if (!previous || entryQaIdentity(previous) === entryQaIdentity(projected)) return projected
  const expectedStable = `entry:${previous.componentId}:${previous.sourceName ?? previous.name}`
  const retained = { ...projected, componentId: previous.componentId }
  if (previous.type === 'mcp' && projected.type === 'mcp' && previous.id === projected.id && previous.provider === projected.provider
    && previous.mcpInventory?.mode === 'generic' && projected.mcpInventory?.mode === 'generic'
    && stableId === expectedStable && previous.componentId.includes(':mcp:pypi:')
    && projected.componentId === previous.componentId.replace(':mcp:pypi:', ':mcp:python:')
    && entryQaIdentity(previous) === entryQaIdentity(retained)) return retained
  throw new Error('Product ID belongs to a different source identity/revision')
}

/** 数据：请求与同一工作区；算法：只读解析来源、产品投影、实际证据及审核，计算确定性的发布计划。 */
async function prepare(value: unknown, input: EntryIntakeWorkspace, heldLocks = false): Promise<Prepared> {
  const request = parseEntryIntakeRequest(value), workspace = await workspacePaths(input)
  await assertNoIntakePublication(workspace.catalogRoot)
  if (request.production) {
    for (const reference of [request.production.manifest, ...request.production.artifacts]) {
      const bytes = (await readIntakeFile(intakeChild(workspace.evidenceRoot, reference.path), false, 64 * 1024 * 1024))!
      if (intakeHash(bytes) !== reference.sha256) throw new Error('Production evidence checksum mismatch')
    }
  }
  if (!heldLocks) {
    for (const lock of [resolve(workspace.catalogRoot, INTAKE_LOCK), resolve(dirname(workspace.inventoryPath), '.entry-source-writer.lock')]) {
      if (await readIntakeFile(lock, true, 65536)) throw new Error('Shared Inventory/Entry writer is busy; retry the preview')
    }
  }
  const originals = await snapshot(workspace, request), digest = baseline(originals, workspace)
  if (request.expectedBaselineDigest && request.expectedBaselineDigest !== digest) throw new Error('Intake baseline changed; create a new plan')
  const at = (name: string) => originals.get(resolve(workspace.catalogRoot, name))!
  const index = parseEntryIndex(JSON.parse(at('data/entry-index.json').toString('utf8')))
  const catalog = object(JSON.parse(at('data/catalog-index.json').toString('utf8')), 'catalog')
  if (!Array.isArray(catalog.entries)) throw new Error('Invalid catalog index')
  const catalogRows = [...catalog.entries] as { file: string; entry: unknown }[]
  const targets = new Map(catalogRows.map(row => { const parsed = parseCatalogEntry(row.entry, row.file); return [parsed.id, { parsed, row }] }))
  const files = new Map<string, Buffer>()
  for (const file of request.catalogFiles ?? []) {
    const path = intakeChild(resolve(workspace.catalogRoot, 'data/locks'), file.path)
    const bytes = (await readIntakeFile(intakeChild(workspace.evidenceRoot, file.artifact.path), false, 32 * 1024 * 1024))!
    if (intakeHash(bytes) !== file.artifact.sha256) throw new Error('Catalog lock evidence checksum mismatch')
    object(JSON.parse(bytes.toString('utf8')), 'npm lock')
    const previous = originals.get(path)
    if (previous && !previous.equals(bytes)) throw new Error('Cannot replace an occupied catalog lock')
    files.set(path, bytes)
  }
  for (const raw of request.catalogEntries) {
    const parsed = parseCatalogEntry(raw)
    const existing = targets.get(parsed.id)
    if (existing) {
      if (stableJson(existing.row.entry) !== stableJson(raw)) {
        validateCatalogUpdate(existing.row.entry, raw, request, index)
        const path = intakeChild(resolve(workspace.catalogRoot, 'data/plugins'), existing.row.file)
        files.set(path, Buffer.from('# LOCKED: false\n' + yamlStringify(JSON.parse(stableJson(raw)))))
        existing.row.entry = raw
        targets.set(parsed.id, { parsed, row: existing.row })
      }
      continue
    }
    const file = `entry-intake-${intakeHash(parsed.id).slice(0, 24)}.yml`
    const path = resolve(workspace.catalogRoot, 'data/plugins', file)
    if (originals.has(path)) throw new Error('Catalog filename collision')
    originals.set(path, undefined)
    // 数据：同一Catalog JSON对象；算法：先固定对象键顺序，再生成YAML，保证计划保存/读取后仍有相同字节摘要。
    files.set(path, Buffer.from(yamlStringify(JSON.parse(stableJson(raw)))))
    const row = { file, entry: raw }
    catalogRows.push(row); targets.set(parsed.id, { parsed, row })
  }
  validateCatalogEntries([...targets.values()].map(value => value.parsed))
  // The catalog digest uses the same name/NUL/content algorithm as buildCatalogIndex.
  const { createHash } = await import('node:crypto')
  const catalogHash = createHash('sha256')
  for (const row of [...catalogRows].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)) {
    const path = intakeChild(resolve(workspace.catalogRoot, 'data/plugins'), row.file)
    const bytes = files.get(path) ?? originals.get(path)
    if (!bytes) throw new Error(`Catalog index has no source file: ${row.file}`)
    catalogHash.update(row.file); catalogHash.update(Uint8Array.of(0)); catalogHash.update(bytes.toString('utf8').replace(/\r\n?/g, '\n'))
  }
  const catalogDocument = { ...catalog, entries: catalogRows.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0), source_digest: `sha256:${catalogHash.digest('hex')}` }
  const inventory = mergeInventory(readInventory(originals, workspace), request.entries.map(item => item.inventoryEntry))
  const inventoryBytes = json(inventory)
  const projection = buildEntryIndex(inventory, catalogDocument, JSON.parse(at('data/candidates/index.json').toString('utf8')), `sha256:${intakeHash(inventoryBytes)}`)
  const policy = parseEntryQaPolicy(JSON.parse(at('data/entry-qa-policy.json').toString('utf8')))
  const nextById = new Map(index.entries.map(entry => [entry.id, entry]))
  const decisionsBytes = at(INTAKE_DECISIONS)
  const decisions = decisionsBytes ? object(JSON.parse(decisionsBytes.toString('utf8')), 'intake decisions') : undefined
  const approved = new Map((decisions ? parseEntryIndex(decisions.index).entries : []).map(entry => [entry.id, entry]))
  const changes: EntryIntakeChange[] = []
  const now = new Date()
  for (const item of request.entries) {
    const raw = item.inventoryEntry, stableId = String(raw.stable_id), reasons: string[] = []
    const source = object(raw.source, 'source'), locator = object(raw.locator, 'locator')
    const matches = projection.entries.filter(entry => entry.source.repository.toLowerCase() === `https://github.com/${String(source.repository).toLowerCase()}`
      && entry.source.revision === source.revision && entry.type === (raw.type === 'mcp-tool' ? 'mcp' : raw.type)
      && (entry.sourceName ?? entry.name) === raw.name
      && (typeof locator.definition_file !== 'string' || entry.evidence.includes(locator.definition_file)))
    if (matches.length !== 1) { changes.push({ stableId, operation: 'blocked', reasons: ['Source must project to exactly one product Entry'] }); continue }
    let entry = matches[0]!
    const previous = nextById.get(entry.id)
    try {
      entry = retainLegacyPythonMcpIdentity(stableId, previous, entry)
      const target = targets.get(entry.install?.source ?? '')?.parsed
        ?? [...targets.values()].find(value => value.parsed.install.specifier === entry.install?.source)?.parsed
      if (!target || entry.trust !== 'formal' || !entry.install || entry.install.requiresAllowUnreviewed) throw new Error('A reviewed reproducible install target is required')
      if (target.install.lockFile) {
        const lock = files.get(intakeChild(resolve(workspace.catalogRoot, 'data/locks'), target.install.lockFile)) ?? originals.get(intakeChild(resolve(workspace.catalogRoot, 'data/locks'), target.install.lockFile))
        if (!lock || `sha256:${intakeHash(lock)}` !== target.install.lockSha256) throw new Error('Reviewed npm lock is missing or has the wrong checksum')
      }
      const license = object(raw.license, 'license')
      if (typeof license.expression !== 'string' || !license.expression.trim()) throw new Error('Source license evidence is missing')
      const qaReport = await evidence(item.qa, workspace)
      if (!Array.isArray(qaReport.rows)) throw new Error('QA must be a normalized report with rows')
      const rows = qaReport.rows.filter(value => object(value, 'QA row').stable_id === stableId)
      if (rows.length !== 1) throw new Error('QA must contain exactly one matching stable_id')
      const qa = object(rows[0], 'QA row')
      if (qa.sourceRevision !== source.revision || qa.verificationMode !== 'startup') throw new Error('QA fixed revision/startup mode does not match')
      const stages = object(qa.stageObservations, 'stageObservations')
      const installation = object(stages.installation, 'installation').status, startup = object(stages.startup, 'startup').status
      if (!['passed', 'not-applicable'].includes(String(installation)) || !['passed', 'not-applicable'].includes(String(startup))) throw new Error('Installation/startup QA is incomplete')
      const issue = formalQaEvidenceIssue(qa as FormalQaEvidence, { type: entry.type, repository: String(source.repository), revision: String(source.revision),
        directory: String(object(raw.installation, 'installation').package_directory ?? '.'), toolName: String(raw.name), inventoryEntry: raw })
      if (issue) throw new Error(issue)
      const runtimeAlias = target.verification.runtimeToolAliases?.[String(raw.name)]
      if (runtimeAlias !== undefined && runtimeAlias !== verifiedFormalMcpToolName(qa as FormalQaEvidence, {
        repository: String(source.repository), revision: String(source.revision), toolName: String(raw.name),
      })) throw new Error('Catalog runtime alias differs from the exact-source QA tool name')
      const plan = object(qa.plan, 'QA plan')
      if (plan.resolvedSource !== target.install.specifier) throw new Error('QA install source differs from reviewed target')
      const observedAt = text(qa.observedAt, 'QA observedAt')
      if (!Number.isFinite(Date.parse(observedAt)) || Date.parse(observedAt) > now.getTime()) throw new Error('QA observedAt must be a real nonfuture timestamp')
      const business = await evidence(item.business, workspace)
      const generated = reviewedGeneratedMcpEntry(raw)
      const observations = formalRuntimeObservations({ ...qa, verificationEvidence: [business] }, now, raw)
      const businessTool = entry.type === 'mcp' ? verifiedFormalMcpToolName(qa as FormalQaEvidence, { repository: String(source.repository), revision: String(source.revision), toolName: String(raw.name) }) : undefined
      const businessRepository = generated ? 'https://github.com/' + generated.wrapper_source.repository : entry.source.repository
      const acceptedBusiness = observations.find(record => record.level === 'business' && record.subject.repository.toLowerCase() === businessRepository.toLowerCase()
        && (entry.type !== 'mcp' || record.toolNames?.includes(businessTool ?? entry.sourceName ?? entry.name)))
      if (!acceptedBusiness) throw new Error('Current exact-source business verification is required')
      const artifactPin = target.install.integrity ?? target.install.integrities?.[acceptedBusiness.environment.platform]
      if (artifactPin && (acceptedBusiness.subject.artifactDigest !== artifactPin || object(plan.details ?? {}, 'QA plan details').integrity !== artifactPin)) throw new Error('QA/business artifact checksum differs from reviewed installation')
      const review = await evidence(item.review, workspace)
      if (review.decision !== 'approved' || review.stableId !== stableId || review.inventorySha256 !== intakeHash(stableJson(raw))
        || review.qaSha256 !== item.qa.sha256 || review.businessSha256 !== item.business.sha256
        || review.installSource !== target.install.specifier || review.sourceRevision !== source.revision) throw new Error('Maintainer review is not bound to these source facts, installation and evidence')
      text(review.reviewer, 'reviewer')
      if (!Number.isFinite(Date.parse(String(review.reviewedAt))) || Date.parse(String(review.reviewedAt)) > now.getTime()) throw new Error('Invalid review timestamp')
      const identity = entryQaIdentity(entry), current = policy.records[identity]
      if (current && Date.parse(current.observedAt) > Date.parse(observedAt)) {
        if (!current.eligible) throw new Error('Newer QA blocks Formal admission')
      } else if (current && Date.parse(current.observedAt) === Date.parse(observedAt) && current.evidenceSha256 !== item.qa.sha256) {
        throw new Error('Conflicting QA at the same observation time')
      } else policy.records[identity] = { stableId, status: 'installed', observedAt, verificationMode: 'startup', installation: String(installation), startup: String(startup), evidenceSha256: item.qa.sha256, eligible: true }
      approved.set(entry.id, entry); nextById.set(entry.id, entry)
      changes.push({ stableId, entryId: entry.id, operation: !previous ? 'add' : previous.trust !== 'formal' ? 'promote' : stableJson(previous) === stableJson(entry) ? 'noop' : 'update', reasons })
    } catch (error) { changes.push({ stableId, entryId: entry.id, operation: 'blocked', reasons: [error instanceof Error ? error.message : String(error)] }) }
  }
  const ready = changes.every(change => change.operation !== 'blocked')
  const catalogInfo = { sourceDigest: catalogDocument.source_digest, installTargets: catalogRows.length,
    installTargetsByType: Object.fromEntries(TYPES.map(type => [type, [...targets.values()].filter(value => value.parsed.type === type).length])) as Record<typeof TYPES[number], number> }
  let next = ready ? applyEntryQaPolicy(replaceIntakeEntries(index, [...nextById.values()], catalogInfo), parseEntryQaPolicy(policy)) : index
  if (ready && changes.some(change => next.entries.find(entry => entry.id === change.entryId)?.trust !== 'formal')) throw new Error('Formal gate rejected planned Entry')
  if (ready) {
    const requestedIds = new Set(changes.map(change => change.entryId))
    const originalById = new Map(index.entries.map(entry => [entry.id, entry]))
    if (next.entries.some(entry => !requestedIds.has(entry.id) && stableJson(entry) !== stableJson(originalById.get(entry.id)))) throw new Error('Unrelated Entries require QA reconciliation; synchronize the active QA index first')
  }
  if (ready) {
    const oldSourceBytes = originals.get(sourcePath(workspace))
    const oldSource = oldSourceBytes ? object(JSON.parse(oldSourceBytes.toString('utf8')), 'intake sources') : { schemaVersion: 1, entries: [] }
    if (oldSource._locked === true) throw new Error('Persistent intake sources are locked')
    if (oldSource.schemaVersion !== 1 || !Array.isArray(oldSource.entries)) throw new Error('Invalid intake sources')
    const sourceEntries = new Map((oldSource.entries as Record<string, unknown>[]).map(row => [row.stable_id, row]))
    for (const item of request.entries) sourceEntries.set(item.inventoryEntry.stable_id, item.inventoryEntry)
    files.set(sourcePath(workspace), json({ _locked: false, schemaVersion: 1, entries: [...sourceEntries.values()] }))
    const acceptedIndex = replaceIntakeEntries(next, [...approved.values()], catalogInfo)
    files.set(resolve(workspace.catalogRoot, INTAKE_DECISIONS), json({ _locked: false, schemaVersion: 1, index: entryIndexJson(acceptedIndex) }))
    next = { ...next, provenance: { ...next.provenance, inventoryDigest: `sha256:${intakeHash(inventoryBytes)}` } }
    files.set(resolve(workspace.catalogRoot, 'data/entry-index.json'), json(entryIndexJson(next)))
    files.set(resolve(workspace.catalogRoot, 'data/entry-qa-policy.json'), json({ _locked: false, ...policy }))
    files.set(resolve(workspace.catalogRoot, 'data/catalog-index.json'), json(catalogDocument))
    // 数据：已有派生报告及当前审核决定；算法：与Entry同批重建，纳入原发布日志及回滚，不留下过期来源摘要。
    if (originals.get(resolve(workspace.catalogRoot, 'data/candidates/revision-review.json'))) {
      const decisions = originals.get(resolve(workspace.catalogRoot, 'data/sources/revision-review-decisions.json'))
      if (!decisions) throw new Error('Existing revision review requires its source decisions')
      files.set(resolve(workspace.catalogRoot, 'data/candidates/revision-review.json'), json(revisionReviewJson(buildRevisionReview(next, JSON.parse(decisions.toString('utf8'))))))
    }
    const compressed = workspace.inventoryPath.endsWith('.gz') ? gzipSync(inventoryBytes) : inventoryBytes
    if (originals.get(workspace.inventoryPath)) files.set(workspace.inventoryPath, compressed)
    if (originals.get(workspace.inventoryPath + '.part01')) {
      const half = Math.ceil(compressed.length / 2)
      if (half > 50 * 1024 * 1024) throw new Error('Inventory exceeds two-part budget')
      files.set(workspace.inventoryPath + '.part01', compressed.subarray(0, half)); files.set(workspace.inventoryPath + '.part02', compressed.subarray(half))
    }
    // Build search using the existing standardization merger, entirely in a temporary staging directory during commit.
  }
  const outputs = [...files].map(([path, bytes]) => ({ path, sha256: intakeHash(bytes) })).sort((a, b) => a.path.localeCompare(b.path))
  const requestDigest = intakeHash(stableJson(request))
  const planId = intakeHash(stableJson({ baselineDigest: digest, requestDigest, outputs, changes }))
  return { plan: { schemaVersion: 1, planId, baselineDigest: digest, requestDigest, request, ready, before: index.counts, after: next.counts, changes, outputs }, files, originals }
}

/** 数据：补录请求与共享工作区；算法：返回只读计划，不创建文件、不运行安装或业务调用。 */
export async function planEntryIntake(request: unknown, workspace: EntryIntakeWorkspace): Promise<EntryIntakePlan> {
  const result = (await prepare(request, workspace)).plan
  logger.info('planned', { requestId: result.request.requestId, ready: result.ready, entries: result.changes.length })
  return result
}

/** 数据：目标文件和内容；算法：同目录临时文件加 rename，避免单个文件被读到半写状态。 */
async function replaceFile(path: string, bytes: Buffer): Promise<void> {
  await assertIntakePath(path)
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + `.intake-${process.pid}.tmp`
  await writeFile(temporary, bytes, { flag: 'wx' })
  try { await rename(temporary, path) } finally { await unlink(temporary).catch(() => {}) }
}

/** 数据：已预览计划与同一工作区；算法：加锁重验全部输入，备份后发布并写回执，异常完整回滚。 */
export async function commitEntryIntake(plan: EntryIntakePlan, input: EntryIntakeWorkspace): Promise<EntryIntakeReceipt> {
  if (plan.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(plan.planId) || !/^[a-f0-9]{64}$/.test(plan.baselineDigest)) throw new Error('Invalid intake plan identity')
  const workspace = await workspacePaths(input), request = parseEntryIntakeRequest(plan.request)
  return withEntryWriterLock(workspace.catalogRoot, () => withIntakeFileLock(resolve(dirname(workspace.inventoryPath), '.entry-source-writer.lock'), async () => {
    await assertNoIntakePublication(workspace.catalogRoot)
    const receiptFile = receiptPath(workspace, request.requestId), previous = await readIntakeFile(receiptFile, true)
    if (previous) {
      const receipt = JSON.parse(previous.toString('utf8')) as EntryIntakeReceipt
      if (receipt.schemaVersion !== 1 || receipt.requestId !== request.requestId) throw new Error('Invalid stored intake receipt')
      if (receipt.requestDigest !== intakeHash(stableJson(request))) throw new Error('requestId was already committed with different content')
      return receipt
    }
    const prepared = await prepare(request, workspace, true)
    if (!plan.ready || !prepared.plan.ready) throw new Error('Cannot commit blocked intake plan')
    if (prepared.plan.planId !== plan.planId || prepared.plan.baselineDigest !== plan.baselineDigest) throw new Error('Plan inputs or baseline changed; create a new plan')
    const directory = resolve(workspace.catalogRoot, 'generated/entry-intake/transactions', plan.planId)
    await assertIntakePath(directory)
    await mkdir(directory, { recursive: true })
    await writeFile(resolve(directory, 'request.json'), json({ _locked: false, ...request }))
    const archive = resolve(directory, 'evidence')
    await mkdir(archive, { recursive: true })
    const artifacts = new Map(request.entries.flatMap(item => [item.qa, item.business, item.review]).concat((request.catalogFiles ?? []).map(file => file.artifact), request.production ? [request.production.manifest, ...request.production.artifacts] : []).map(reference => [reference.sha256, reference]))
    for (const reference of artifacts.values()) {
      const bytes = (await readIntakeFile(intakeChild(workspace.evidenceRoot, reference.path), false, 64 * 1024 * 1024))!
      if (intakeHash(bytes) !== reference.sha256) throw new Error('Evidence changed while staging intake')
      const destination = resolve(archive, reference.sha256 + '.json'), previous = await readIntakeFile(destination, true)
      if (previous && !previous.equals(bytes)) throw new Error('Archived evidence checksum mismatch')
      if (!previous) await writeFile(destination, bytes, { flag: 'wx' })
    }
    const staged = resolve(directory, 'stage')
    await mkdir(staged, { recursive: true })
    await writeFile(resolve(staged, 'entry-index.json'), prepared.files.get(resolve(workspace.catalogRoot, 'data/entry-index.json'))!)
    await writeLocalSearchIndex(await buildLocalSearchIndex(resolve(staged, 'entry-index.json'), resolve(workspace.catalogRoot, 'data/standardization/entries.jsonl')), resolve(staged, 'search-index.json'))
    const check = await checkLocalSearchIndex(resolve(staged, 'entry-index.json'), resolve(workspace.catalogRoot, 'data/standardization/entries.jsonl'), resolve(staged, 'search-index.json'))
    for (const key of ['duplicateProductIds', 'duplicateIndexedIds', 'missingIndexedIds', 'unexpectedIndexedIds'] as const) assert.equal(check[key].length, 0, `Search index failed: ${key}`)
    prepared.files.set(resolve(workspace.catalogRoot, 'data/search-index.json'), (await readIntakeFile(resolve(staged, 'search-index.json')))!)
    const receipt: EntryIntakeReceipt = { ...(request.production ? { production: request.production } : {}), schemaVersion: 1, producer: request.producer, evidenceRoot: workspace.evidenceRoot,
      evidence: request.entries.map(item => ({ stableId: String(item.inventoryEntry.stable_id), qa: item.qa, business: item.business, review: item.review })), requestId: request.requestId, requestDigest: prepared.plan.requestDigest, planId: plan.planId,
      baselineDigest: plan.baselineDigest, publishedDigest: intakeHash(stableJson([...prepared.files].map(([path, bytes]) => [path, intakeHash(bytes)]))),
      changes: prepared.plan.changes, before: prepared.plan.before, after: prepared.plan.after, committedAt: new Date().toISOString() }
    prepared.files.set(receiptFile, json(receipt)); prepared.originals.set(receiptFile, undefined)
    const manifest: { path: string; before: string | null; after: string; backup: string }[] = []
    let n = 0
    for (const [path, bytes] of prepared.files) {
      const original = prepared.originals.get(path)
      const backup = String(n++) + '.before'
      if (original) await writeFile(resolve(directory, backup), original)
      manifest.push({ path, before: original === undefined ? null : intakeHash(original), after: intakeHash(bytes), backup })
    }
    await writeFile(resolve(directory, 'journal.json'), json({ schemaVersion: 1, workspace, files: manifest }))
    // Recheck after staging: cooperating legacy writers use the same lock; external edits must invalidate the plan.
    if (baseline(await snapshot(workspace, request), workspace) !== plan.baselineDigest) throw new Error('Baseline changed while staging intake')
    const marker = resolve(workspace.catalogRoot, INTAKE_MARKER)
    await replaceFile(marker, json({ _locked: false, schemaVersion: 1, transaction: plan.planId }))
    try {
      for (const [path, bytes] of prepared.files) await replaceFile(path, bytes)
      await unlink(marker)
    } catch (error) {
      // Keep the marker if rollback itself fails, so readers fail closed until explicit recovery.
      await rollbackIntake(workspace)
      throw error
    }
    logger.info('committed', { requestId: request.requestId, entries: receipt.after.entries, formal: receipt.after.formalEntries })
    return receipt
  }))
}

/** 数据：未完成事务；算法：先核对所有当前/备份摘要与路径，再恢复整批，拒绝覆盖第三方改动。 */
async function rollbackIntake(workspace: EntryIntakeWorkspace): Promise<void> {
  const markerPath = resolve(workspace.catalogRoot, INTAKE_MARKER), bytes = await readIntakeFile(markerPath, true)
  if (!bytes) return
  const marker = object(JSON.parse(bytes.toString('utf8')), 'publication marker')
  if (!/^[a-f0-9]{64}$/.test(String(marker.transaction))) throw new Error('Invalid intake transaction')
  const directory = resolve(workspace.catalogRoot, 'generated/entry-intake/transactions', String(marker.transaction))
  const journal = object(JSON.parse((await readIntakeFile(resolve(directory, 'journal.json')))!.toString('utf8')), 'journal')
  if (stableJson(journal.workspace) !== stableJson(workspace) || !Array.isArray(journal.files)) throw new Error('Recovery workspace differs from journal')
  const fixed = new Set(['data/entry-index.json', 'data/entry-qa-policy.json', 'data/catalog-index.json', 'data/search-index.json', 'data/candidates/revision-review.json', INTAKE_DECISIONS].map(path => resolve(workspace.catalogRoot, path)))
  for (const path of [workspace.inventoryPath, workspace.inventoryPath + '.part01', workspace.inventoryPath + '.part02', sourcePath(workspace)]) fixed.add(path)
  const restore: { path: string; bytes: Buffer | undefined }[] = []
  for (const value of journal.files) {
    const row = object(value, 'journal file'), path = text(row.path, 'journal path')
    if (!fixed.has(path) && !new RegExp('^' + escapeRegex(resolve(workspace.catalogRoot, 'data/plugins')) + '/entry-intake-[a-f0-9]{24}\\.yml$').test(path)
      && !(path.startsWith(resolve(workspace.catalogRoot, 'data/locks') + '/') && path.endsWith('.package-lock.json') && intakeChild(resolve(workspace.catalogRoot, 'data/locks'), path.slice(resolve(workspace.catalogRoot, 'data/locks').length + 1)) === path)
      && !new RegExp('^' + escapeRegex(resolve(workspace.catalogRoot, 'generated/entry-intake/receipts')) + '/[a-f0-9]{64}\\.json$').test(path)) throw new Error('Recovery target is outside allowed outputs')
    if (!/^\d+\.before$/.test(String(row.backup)) || (row.before !== null && !/^[a-f0-9]{64}$/.test(String(row.before))) || !/^[a-f0-9]{64}$/.test(String(row.after))) throw new Error('Invalid recovery digest/backup')
    const current = await readIntakeFile(path, true), actual = current === undefined ? null : intakeHash(current)
    if (actual !== row.before && actual !== row.after) throw new Error(`Recovery found an external modification: ${path}`)
    const before = row.before === null ? undefined : await readIntakeFile(resolve(directory, String(row.backup)))
    if (before && intakeHash(before) !== row.before) throw new Error('Recovery backup checksum mismatch')
    restore.push({ path, bytes: before })
  }
  for (const row of restore.reverse()) {
    if (row.bytes) await replaceFile(row.path, row.bytes)
    else await unlink(row.path).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  await unlink(markerPath)
  logger.info('rolled-back', { transaction: marker.transaction })
}
/** 数据：固定发布根路径；算法：转义正则元字符以校验恢复边界。 */
function escapeRegex(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** 数据：工作区；算法：排他恢复已中断发布；崩溃遗留锁需先确认原进程退出。 */
export async function recoverEntryIntake(input: EntryIntakeWorkspace): Promise<void> {
  const workspace = await workspacePaths(input)
  for (const path of [resolve(workspace.catalogRoot, INTAKE_LOCK), resolve(dirname(workspace.inventoryPath), '.entry-source-writer.lock')]) {
    const bytes = await readIntakeFile(path, true, 65536)
    if (!bytes) continue
    const lock = object(JSON.parse(bytes.toString('utf8')), 'writer lock')
    if (!Number.isSafeInteger(lock.pid) || Number(lock.pid) <= 0) throw new Error('Invalid stale lock; inspect manually')
    try { process.kill(Number(lock.pid), 0); throw new Error('Writer process is still running; recovery refused') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    if (!(await readIntakeFile(path))!.equals(bytes)) throw new Error('Writer lock changed during recovery')
    await unlink(path)
  }
  await withEntryWriterLock(workspace.catalogRoot, () => withIntakeFileLock(resolve(dirname(workspace.inventoryPath), '.entry-source-writer.lock'), () => rollbackIntake(workspace)))
}
