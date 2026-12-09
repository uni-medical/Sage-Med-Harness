// LOCKED: false
import {readdir, unlink, writeFile, mkdir} from 'node:fs/promises'
import {resolve} from 'node:path'
import {parseEntryIndex, replaceEntryIndexEntries, type CatalogUnitEntry, type EntryIndex} from './entry-index.js'
import {catalogLocatorKey} from './catalog-locator.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {REPO_PATHS} from '../shared/paths.js'
import {
  assertIntakePath,
  assertIntakePathSync,
  currentRunProcess,
  entryWriterWaitMs,
  intakeChild,
  intakeHash,
  maximumLockWaitMs,
  readIntakeFile,
  runProcessExited,
  withIntakeFileLock,
  withManagedProcessLock,
} from '../shared/fs-lock.js'

export {
  assertIntakePath,
  assertIntakePathSync,
  currentRunProcess,
  entryWriterWaitMs,
  intakeChild,
  intakeHash,
  maximumLockWaitMs,
  readIntakeFile,
  runProcessExited,
  withIntakeFileLock,
  withManagedProcessLock,
}

export const INTAKE_DECISIONS = REPO_PATHS.devOverrides
export const INTAKE_MARKER = REPO_PATHS.intakeMarker
export const INTAKE_LOCK = REPO_PATHS.intakeLock

/** 数据：活动产品根；算法：未完成跨文件发布期间阻止消费者读取混合批次。 */
export async function assertNoIntakePublication(root: string): Promise<void> {
  if (await readIntakeFile(resolve(root, INTAKE_MARKER), true)) throw new Error('Entry intake publication is incomplete; run inventory intake recover before reading or writing')
}

/** 数据：活动产品根与维护操作；算法：原流程和补录使用同一排他锁，异常时释放。 */
export async function withEntryWriterLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  return withIntakeFileLock(resolve(root, INTAKE_LOCK), operation)
}

function acceptedIntakeIndex(bytes: Buffer): EntryIndex {
  const raw = JSON.parse(bytes.toString('utf8'))
  const document = raw?.intakeDecisions !== undefined ? raw.intakeDecisions : raw
  if (document?.schemaVersion !== 1 || document._locked !== false) throw new Error('Invalid entry intake decisions')
  return parseEntryIndex(document.index)
}

/** Bind published additions to the current product identities before projecting them for discovery. */
export function publishedIntakeIds(index: EntryIndex, bytes?: Buffer): Set<string> {
  if (bytes === undefined) return new Set()
  const current = new Map(index.entries.map(entry => [entry.id, entry]))
  const ids = new Set<string>()
  for (const accepted of acceptedIntakeIndex(bytes).entries) {
    const entry = current.get(accepted.id)
    if (entry === undefined) continue
    if (entry.type !== accepted.type || entry.componentId !== accepted.componentId
      || snapshotDigest(entry.source) !== snapshotDigest(accepted.source)
      || entry.selection !== accepted.selection || (entry.sourceName ?? entry.name) !== (accepted.sourceName ?? accepted.name)) {
      throw new Error(`Published intake identity conflicts with the current Entry: ${entry.id}`)
    }
    ids.add(entry.id)
  }
  return ids
}

/** 数据：重新生成的产品索引与已审核补录决定；算法：按同一 ID 合并，身份冲突阻止发布，最新 QA 仍由调用者统一执行。 */
export async function mergeAcceptedEntryIntake(index: EntryIndex, root: string): Promise<EntryIndex> {
  await assertNoIntakePublication(root)
  const bytes = await readIntakeFile(resolve(root, INTAKE_DECISIONS), true)
  if (bytes === undefined) return index
  const accepted = acceptedIntakeIndex(bytes)
  const activeBytes = await readIntakeFile(resolve(root, REPO_PATHS.entryIndex))
  const active = new Map(parseEntryIndex(JSON.parse(activeBytes!.toString('utf8'))).entries.map(entry => [entry.id, entry]))
  const entries = new Map(index.entries.map(entry => [entry.id, entry]))
  for (const entry of accepted.entries) {
    const existing = entries.get(entry.id)
    if (existing && (existing.type !== entry.type || existing.componentId !== entry.componentId
      || existing.source.repository.toLowerCase() !== entry.source.repository.toLowerCase()
      || existing.source.revision !== entry.source.revision || existing.selection !== entry.selection
      || (existing.sourceName ?? existing.name) !== (entry.sourceName ?? entry.name))) throw new Error(`Accepted intake identity conflicts with regenerated Entry: ${entry.id}`)
    const current = active.get(entry.id)
    if (current && (current.type !== entry.type || current.componentId !== entry.componentId
      || current.source.repository.toLowerCase() !== entry.source.repository.toLowerCase()
      || current.source.revision !== entry.source.revision || current.selection !== entry.selection
      || (current.sourceName ?? current.name) !== (entry.sourceName ?? entry.name))) throw new Error(`Active Entry identity conflicts with accepted intake: ${entry.id}`)
    // A later successful QA does not reapprove a previously withdrawn Formal Entry.
    entries.set(entry.id, current?.trust === 'candidate' ? { ...entry, trust: 'candidate',
      ...(entry.install === undefined ? {} : { install: { ...entry.install, requiresAllowUnreviewed: true, verification: 'listed', installability: 'inspect' } }),
    } : entry)
  }
  const acceptedTargets = new Set(accepted.entries.flatMap(entry => entry.install === undefined ? [] : [catalogLocatorKey(entry.install.source)]))
  return replaceIntakeEntries({
    ...index,
    unmappedInstallTargets: index.unmappedInstallTargets.filter(target => !acceptedTargets.has(catalogLocatorKey(target))),
  }, [...entries.values()], {
    sourceDigest: index.provenance.catalogSourceDigest, installTargets: index.counts.installTargets,
    installTargetsByType: index.counts.installTargetsByType,
  })
}

/** 数据：替换后的 Entry 集合或已批准子集；算法：同步所选 MCP 来源统计，再使用原校验器重算单元与摘要。 */
export function replaceIntakeEntries(index: EntryIndex, entries: CatalogUnitEntry[], catalog = {
  sourceDigest: index.provenance.catalogSourceDigest, installTargets: index.counts.installTargets,
  installTargetsByType: index.counts.installTargetsByType,
}): EntryIndex {
  const mcps = entries.filter(entry => entry.type === 'mcp')
  const providers = (rows: CatalogUnitEntry[]) => new Set(rows.map(entry => entry.componentId)).size
  // 来源摘要仍绑定原完整扫描；toolEntries 只统计当前索引选中的工具，不携带无关 Provider。
  const sourceIdentity = (row: EntryIndex['specializedMcpInventories'][number]) => `${catalogLocatorKey(row.repository).slice('github:'.length)}:${row.componentId}`
  const specializedMcpInventories = index.specializedMcpInventories.flatMap(row => {
    const selected = mcps.filter(entry => entry.mcpInventory?.mode === 'specialized'
      && entry.source.repository === row.repository && entry.source.revision === row.revision
      && entry.componentId.toLowerCase() === sourceIdentity(row).toLowerCase() && entry.mcpInventory.adapter === row.adapter)
    return selected.length ? [{ ...row, toolEntries: selected.length }] : []
  })
  const sourceInventoryDigests = Object.fromEntries(specializedMcpInventories.map(row => [sourceIdentity(row), index.provenance.sourceInventoryDigests[sourceIdentity(row)]!]))
  return replaceEntryIndexEntries({ ...index, specializedMcpInventories,
    provenance: { ...index.provenance, sourceInventoryDigests }, counts: { ...index.counts, mcp: { ...index.counts.mcp,
    providers: providers(mcps) + index.counts.mcp.staticEmptyProviders + index.counts.mcp.unknownProviders,
    providersWithEntries: providers(mcps), formalProviders: providers(mcps.filter(entry => entry.trust === 'formal')),
    genericProviders: providers(mcps.filter(entry => entry.mcpInventory?.mode === 'generic')) + index.counts.mcp.staticEmptyProviders + index.counts.mcp.unknownProviders,
    genericToolEntries: mcps.filter(entry => entry.mcpInventory?.mode === 'generic').length,
    specializedProviders: providers(mcps.filter(entry => entry.mcpInventory?.mode === 'specialized')),
    specializedToolEntries: mcps.filter(entry => entry.mcpInventory?.mode === 'specialized').length,
  } } }, entries, catalog)
}

/** 数据：活动与暂存 Catalog；算法：保留已接受补录的安装定义，防止旧全量发布遗漏补录来源。 */
export async function preserveAcceptedIntakeCatalogs(root: string, directory: string): Promise<void> {
  const source = resolve(root, REPO_PATHS.installSpecsDir)
  const { parse } = await import('yaml')
  const { parseCatalogEntry } = await import('./catalog.js')
  const preserved = new Set((await readdir(source)).filter(name => /^entry-intake-[a-f0-9]{24}\.yml$/.test(name)))
  // 数据：已接受决定及活动Catalog；算法：同时保留原文件名上的已验证更新，重建不能回退到旧安装定义。
  const decisions = await readIntakeFile(resolve(root, INTAKE_DECISIONS), true)
  if (decisions) {
    const ids = new Set(acceptedIntakeIndex(decisions).entries.map(entry => entry.install?.source).filter(Boolean))
    const catalog = JSON.parse((await readIntakeFile(resolve(root, REPO_PATHS.generatedCatalogIndex)))!.toString('utf8'))
    if (!Array.isArray(catalog.entries)) throw new Error('Invalid catalog index')
    for (const row of catalog.entries) if (ids.has(parseCatalogEntry(row.entry).id)) {
      if (typeof row.file !== 'string' || !/^[^/\\]+\.ya?ml$/.test(row.file)) throw new Error('Invalid accepted catalog filename')
      intakeChild(source, row.file)
      preserved.add(row.file)
    }
  }
  for (const name of preserved) {
    const original = (await readIntakeFile(resolve(source, name)))!
    const target = resolve(directory, name), staged = await readIntakeFile(target, true)
    if (staged && !staged.equals(original)) throw new Error(`Staged catalog conflicts with accepted intake: ${name}`)
    const accepted = parseCatalogEntry(parse(original.toString('utf8')), name)
    await assertIntakePath(directory)
    await mkdir(directory, { recursive: true })
    for (const generatedName of await readdir(directory)) {
      if (generatedName === name || !/\.ya?ml$/.test(generatedName)) continue
      const generatedPath = intakeChild(directory, generatedName)
      const generated = parseCatalogEntry(parse((await readIntakeFile(generatedPath))!.toString('utf8')), generatedName)
      if (generated.id !== accepted.id) continue
      if (generated.type !== accepted.type || generated.source.repository.toLowerCase() !== accepted.source.repository.toLowerCase()
        || generated.source.revision !== accepted.source.revision || generated.install.specifier !== accepted.install.specifier) throw new Error(`Generated target conflicts with accepted intake: ${accepted.id}`)
      // Exact-source generated metadata cannot replace the accepted installation review.
      await unlink(generatedPath)
    }
    if (!staged) { await writeFile(target, original, { flag: 'wx' }) }
  }
}
