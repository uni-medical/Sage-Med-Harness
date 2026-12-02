// LOCKED: false
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mkdir, rename, unlink, writeFile} from 'node:fs/promises'
import {lstatSync, readFileSync} from 'node:fs'
import {assertIntakePath, assertNoIntakePublication, readIntakeFile, withIntakeFileLock, INTAKE_LOCK} from './entry-intake-state.js'
import {defaultUserInventoryRoot} from '../inventory/user-inventory.js'
import type {CapabilityRegistry} from '../relations/capability-registry.js'
import type {SearchResult} from '../catalog/marketplace-types.js'
import {my_logger} from '../shared/my-logger.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

export interface EntryEditPatch { name?: string; description?: string; tags?: string[] }
export interface EntryEditRow {
  id: string; source: {repository: string; revision: string}; componentId: string
  excluded: boolean; patch: EntryEditPatch; reason: string; updatedAt: string
}
export interface EntryEditPolicy { _locked: false; schemaVersion: 1; entries: EntryEditRow[]; history: Array<{at: string; id: string; operation: string; reason: string; before: EntryEditRow | null; after: EntryEditRow}> }

/** 数据：可选部署路径；算法：用户策略保存在用户数据目录（默认 ~/.dsh-med/user-inventory），与原生来源和信任事实分开。 */
export const defaultEntryEditPolicyPath = (): string => resolve(process.env.DSH_MED_ENTRY_POLICY ?? resolve(defaultUserInventoryRoot(), 'edits.json'))
/** 数据：旧安装包位置；算法：仅在尚无用户策略时只读兼容旧策略，首次编辑保存到用户集合目录。 */
export const legacyEntryEditPolicyPath = (): string => resolve(dirname(dirname(fileURLToPath(import.meta.url))), '../data/entry-edit-policy.json')

/** 数据：用户补丁；算法：只接受展示字段，拒绝身份、来源、信任和安装变更。 */
export function parseEntryEditPatch(value: unknown): EntryEditPatch {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'patch must be an object')
  const row = value as Record<string, unknown>
  assert(Object.keys(row).every(key => ['name', 'description', 'tags'].includes(key)), 'editable fields: name, description, tags; identity, source and trust are immutable here')
  for (const key of ['name', 'description']) if (row[key] !== undefined) assert(typeof row[key] === 'string' && row[key].trim() && row[key].length <= (key === 'name' ? 500 : 16000) && !/[\0]/.test(row[key]), 'invalid ' + key)
  if (row.tags !== undefined) assert(Array.isArray(row.tags) && row.tags.length <= 64 && row.tags.every(v => typeof v === 'string' && v.trim() && v.length <= 200 && !/[\0\r\n]/.test(v)) && new Set(row.tags).size === row.tags.length, 'invalid tags')
  return structuredClone(row) as EntryEditPatch
}

/** 数据：旁路策略原文；算法：检查版本、记录唯一性和绑定，错误即停止读取。 */
export async function loadEntryEditPolicy(path = defaultEntryEditPolicyPath()): Promise<EntryEditPolicy> {
  const bytes = await readIntakeFile(path, true, 16 * 1024 * 1024)
  if (!bytes) {
    if (path === defaultEntryEditPolicyPath() && !process.env.DSH_MED_ENTRY_POLICY && path !== legacyEntryEditPolicyPath()) return loadEntryEditPolicy(legacyEntryEditPolicyPath())
    return {_locked: false, schemaVersion: 1, entries: [], history: []}
  }
  return parseEntryEditPolicy(JSON.parse(bytes.toString('utf8')))
}

/** 数据：同步检索器使用的策略文件；算法：逐级拒绝链接、限制大小，保持原同步查询 API。 */
export function loadEntryEditPolicySync(path = defaultEntryEditPolicyPath()): EntryEditPolicy {
  let cursor = resolve(path)
  while (true) {
    try {assert(!lstatSync(cursor).isSymbolicLink(), 'Entry policy refuses symlinks')}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error}
    const parent = dirname(cursor); if (parent === cursor) break; cursor = parent
  }
  try {
    const info = lstatSync(path); assert(info.isFile() && info.size <= 16 * 1024 * 1024, 'invalid Entry policy file')
    return parseEntryEditPolicy(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (path === defaultEntryEditPolicyPath() && !process.env.DSH_MED_ENTRY_POLICY && path !== legacyEntryEditPolicyPath()) return loadEntryEditPolicySync(legacyEntryEditPolicyPath())
      return {_locked: false, schemaVersion: 1, entries: [], history: []}
    }
    throw error
  }
}

/** 数据：策略 JSON；算法：异步和同步读取共用同一字段与版本验证。 */
function parseEntryEditPolicy(raw: unknown): EntryEditPolicy {
  const value = raw as EntryEditPolicy
  assert(value && typeof value === 'object', 'invalid Entry edit policy')
  assert(value._locked === false && value.schemaVersion === 1 && Array.isArray(value.entries) && Array.isArray(value.history), 'invalid Entry edit policy')
  const seen = new Set<string>()
  for (const row of value.entries) {
    const pinned = row?.source && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(row.source.repository) && /^[a-f0-9]{40}$/.test(row.source.revision)
    const local = row?.id?.includes(':user/added/') && /^user-inventory:[a-f0-9]{24}$/.test(row.source?.repository) && /^[a-f0-9]{64}$/.test(row.source.revision)
    assert(row && typeof row.id === 'string' && !seen.has(row.id) && (pinned || local) && typeof row.componentId === 'string' && typeof row.excluded === 'boolean' && typeof row.reason === 'string' && row.reason.trim() && Number.isFinite(Date.parse(row.updatedAt)), 'invalid Entry edit binding')
    parseEntryEditPatch(row.patch); seen.add(row.id)
  }
  return value
}

/** 数据：来源与修改记录；算法：只将修改作用于同一固定版本，不向新版本继承。 */
export function matchingEntryEdit(policy: EntryEditPolicy, id: string, revision: string | undefined, componentId?: string, repository?: string): EntryEditRow | undefined {
  return policy.entries.find(row => row.id === id && row.source.revision === revision && (componentId === undefined || row.componentId === componentId) && (repository === undefined || row.source.repository.toLowerCase().replace(/\/$/, '') === repository.toLowerCase().replace(/\/$/, '')))
}

/** 数据：搜索候选与修改策略；算法：先排除指定 Entry，再覆盖展示字段及用于排序的标准化文本。 */
export function editedSearchResults(items: SearchResult[], policy: EntryEditPolicy): SearchResult[] {
  return items.flatMap(item => {
    const row = matchingEntryEdit(policy, item.id, item.metadata?.sourceRevision ?? item.metadata?.revision, item.metadata?.componentId, item.source)
    if (!row) return [item]
    if (row.excluded) return []
    const {name, description, tags} = row.patch
    return [{...item, ...(name === undefined ? {} : {name}), ...(description === undefined ? {} : {description}), ...(tags === undefined ? {} : {categories: tags}),
      ...(item.standardized ? {standardized: {...item.standardized, ...row.patch}} : {}),
      metadata: {...item.metadata, entryEditReason: row.reason, standardizedSearchText: [name ?? item.name, description ?? item.description, (tags ?? item.categories).join(' '), ...item.standardized?.capabilities.map(c => [c.domain, c.subdomain, c.task, ...c.inputs.map(i => i.type), ...c.outputs.map(o => o.type), ...c.database].join(' ')) ?? []].join(' ')}}]
  })
}

/** 数据：已解析的策略；算法：独立计算版本以免只为检查版本而重建能力表。 */
export function entryEditPolicyDigest(policy: EntryEditPolicy): string {
  return createHash('sha256').update(JSON.stringify(policy)).digest('hex')
}

/** 数据：已验证的原能力表；算法：投影展示字段和排除清单，保持原始摘要及关系证据绑定。 */
export function applyRegistryEdits(registry: CapabilityRegistry, policy = loadEntryEditPolicySync()): CapabilityRegistry {
  if (!policy.entries.length) return registry
  const next = structuredClone(registry), excluded: string[] = []
  for (const entry of next.implementations) {
    const row = matchingEntryEdit(policy, entry.id, entry.source.revision, entry.componentId, entry.source.repository)
    if (!row) continue
    Object.assign(entry, row.patch)
    if (row.excluded) excluded.push(entry.id)
  }
  next.searchExcludedEntryIds = excluded
  next.entryEditDigest = entryEditPolicyDigest(policy)
  return next
}

/** 数据：明确修改、原产品及 apply；算法：原锁内校验身份，默认预览；明确提交只原子替换一个策略文件。 */
export async function editEntry(options: {id: string; operation: 'exclude' | 'restore' | 'update'; reason: string; patch?: EntryEditPatch; apply: boolean; catalogRoot: string; policyPath?: string; expectedDigest?: string; reuseIdenticalExclusion?: boolean}) {
  assert(options.reason.trim() && options.reason.length <= 2000, 'a nonempty reason is required')
  const root = resolve(options.catalogRoot), path = options.policyPath ?? defaultEntryEditPolicyPath()
  await assertIntakePath(path)
  const perform = async () => {
    await assertNoIntakePublication(root)
    assert(!(await readIntakeFile(resolve(root, INTAKE_LOCK), true)), 'Entry writer is busy; retry after the catalog writer completes')
    const {loadCliEntryIndex} = await import('../catalog/cli-inventory.js')
    const index = await loadCliEntryIndex(resolve(root, 'data/entry-index.json')), entry = index.entries.find(e => e.id === options.id)
    assert(entry, 'unknown Entry ID')
    if (options.expectedDigest) assert(snapshotDigest(entry) === options.expectedDigest, 'Entry changed since feedback selection')
    const policy = await loadEntryEditPolicy(path), before = policy.entries.find(row => row.id === entry.id) ?? null
    const current = matchingEntryEdit(policy, entry.id, entry.source.revision, entry.componentId, entry.source.repository)
    if (options.apply && options.reuseIdenticalExclusion && options.operation === 'exclude' && current?.excluded && current.reason === options.reason)
      return {status: 'applied', operation: options.operation, policyPath: path, before, after: current, productSourceUnchanged: true}
    const patch = options.operation === 'update' ? {...current?.patch, ...parseEntryEditPatch(options.patch)} : current?.patch ?? {}
    if (options.operation === 'update') assert(options.patch && Object.keys(options.patch).length, 'update requires a nonempty patch')
    const after: EntryEditRow = {id: entry.id, source: entry.source, componentId: entry.componentId, excluded: options.operation === 'exclude' || (options.operation === 'update' && Boolean(current?.excluded)), patch, reason: options.reason, updatedAt: new Date().toISOString()}
    const result = {status: options.apply ? 'applied' : 'preview', operation: options.operation, policyPath: path, before, after, productSourceUnchanged: true}
    if (options.apply) {
      const next: EntryEditPolicy = {...policy, entries: [...policy.entries.filter(row => row.id !== entry.id), after], history: [...policy.history, {at: after.updatedAt, id: entry.id, operation: options.operation, reason: options.reason, before, after}]}
      const content = JSON.stringify(next, null, 2) + '\n'
      assert(Buffer.byteLength(content) <= 16 * 1024 * 1024, 'Entry edit policy exceeds 16 MiB; archive its history before extending it')
      const temporary = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temporary, content, {flag: 'wx'})
        assert(JSON.stringify(await loadEntryEditPolicy(path)) === JSON.stringify(policy), 'Entry edit policy changed during the operation; refusing to overwrite it')
        await rename(temporary, path)
      }
      finally {await unlink(temporary).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})}
      new my_logger('entryedit').info('applied', {id: entry.id, operation: options.operation})
    }
    return result
  }
  if (!options.apply) return perform()
  await mkdir(dirname(path), {recursive: true}); await assertIntakePath(path)
  return withIntakeFileLock(path + '.lock', perform)
}
