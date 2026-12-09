// LOCKED: false
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {constants, existsSync, lstatSync, realpathSync} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readlink, unlink, readdir, writeFile, realpath } from 'node:fs/promises'
import type {FileHandle} from 'node:fs/promises'
import type {Stats} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { parseEntryIndex, replaceEntryIndexEntries, type CatalogUnitEntry, type EntryIndex } from './entry-index.js'
import { catalogLocatorKey } from '../catalog/catalog-locator.js'
import {withProcessLock} from '../shared/process.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

export const INTAKE_DECISIONS = 'data/entry-intake-decisions.json'
export const INTAKE_MARKER = 'data/entry-intake-publishing.json'
export const INTAKE_LOCK = 'data/.entry-writer.lock'

/** 数据：字节或文本；算法：生成固定 SHA-256 摘要，绑定请求、证据与发布基线。 */
export function intakeHash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 数据：维护者指定的路径；算法：拒绝任意层符号链接，避免经父目录逃逸。 */
export async function assertIntakePath(path: string, message?: string): Promise<void> {
  let full = resolve(path)
  // macOS exposes /var and /tmp as fixed system aliases. Normalize only these verified OS
  // aliases, then retain the full ancestry walk: user-created links below them still fail.
  if (process.platform === 'darwin') {
    for (const [alias, target] of [['/var', '/private/var'], ['/tmp', '/private/tmp']] as const) {
      if (full !== alias && !full.startsWith(alias + '/')) continue
      const info = await lstat(alias).catch(() => undefined)
      if (info?.isSymbolicLink() && await realpath(alias) === target) full = resolve(target, relative(alias, full))
      break
    }
  }
  let current = full
  while (true) {
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error(message ?? `Intake refuses symlink: ${current}`)
      // Linux 原生解析一次检查完整祖先链；缺失目标继续回溯，不缓存历史路径结果。
      if (process.platform === 'linux') {
        if (await realpath(current) !== current) throw new Error(message ?? `Intake refuses symlink: ${current}`)
        return
      }
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

/** 数据：同步读取使用的路径；算法：与异步版保持同一祖先链与 macOS 系统别名归一化规则。 */
export function assertIntakePathSync(path: string, message?: string): void {
  let full = resolve(path)
  if (process.platform === 'darwin') {
    for (const [alias, target] of [['/var', '/private/var'], ['/tmp', '/private/tmp']] as const) {
      if (full !== alias && !full.startsWith(alias + '/')) continue
      try {
        if (lstatSync(alias).isSymbolicLink() && realpathSync(alias) === target) full = resolve(target, relative(alias, full))
      } catch { /* ignore */ }
      break
    }
  }
  let current = full
  while (true) {
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(message ?? `Intake refuses symlink: ${current}`)
      if (process.platform === 'linux') {
        if (realpathSync(current) !== current) throw new Error(message ?? `Intake refuses symlink: ${current}`)
        return
      }
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

/** 数据：受限文件与大小；算法：只读普通文件（含可选 .gz 压缩副本并解压还原原字节），缺失可选文件返回 undefined。 */
export async function readIntakeFile(path: string, optional = false, maximum = 512 * 1024 * 1024): Promise<Buffer | undefined> {
  await assertIntakePath(path)
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > maximum) throw new Error(`Intake requires bounded regular file: ${path}`)
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !path.endsWith('.gz')) {
      const gzPath = path + '.gz'
      await assertIntakePath(gzPath)
      try {
        const gzInfo = await lstat(gzPath)
        if (!gzInfo.isFile() || gzInfo.size > maximum) throw new Error(`Intake requires bounded regular file: ${gzPath}`)
        const raw = gunzipSync(await readFile(gzPath))
        if (raw.byteLength > maximum) throw new Error(`Intake requires bounded regular file: ${path}`)
        return raw
      } catch (gzError) {
        if (optional && (gzError as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw gzError
      }
    }
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** 数据：配置的证据根与相对路径；算法：拒绝绝对路径、路径穿越及反斜线。 */
export function intakeChild(root: string, path: string): string {
  if (!path || isAbsolute(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Intake path must be a canonical relative path')
  const target = resolve(root, path)
  if (relative(resolve(root), target).startsWith('..')) throw new Error('Intake path escapes root')
  return target
}

/** 数据：活动产品根；算法：未完成跨文件发布期间阻止消费者读取混合批次。 */
export async function assertNoIntakePublication(root: string): Promise<void> {
  if (await readIntakeFile(resolve(root, INTAKE_MARKER), true)) throw new Error('Entry intake publication is incomplete; run inventory intake recover before reading or writing')
}

/** 数据：活动产品根与维护操作；算法：原流程和补录使用同一排他锁，异常时释放。 */
export async function withEntryWriterLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  return withIntakeFileLock(resolve(root, INTAKE_LOCK), operation)
}

export const maximumLockWaitMs = 5400000
/** 数据：调用方明确提供的提交预算；算法：旧调用保留 45 分钟，新工具显式申请更长预算，避免旧外层计时器先终止检查。 */
export function entryWriterWaitMs(): number {
  const raw = process.env.DSH_MED_ENTRY_WAIT_MS
  if (raw === undefined) return 2700000
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0 || value > maximumLockWaitMs) throw Error('invalid Entry writer wait budget')
  return value
}
const waiterLeaseMs = 15000
interface IntakeWaiter {handle: FileHandle; identity: Stats; path: string; name: string; expires: number}

/** 数据：保持打开的锁或排队票据；算法：按设备与 inode 确认路径仍属于当前持有者。 */
async function ownsIntakeLock(path: string, identity: Stats): Promise<boolean> {
  try {const current = await lstat(path); return current.dev === identity.dev && current.ino === identity.ino}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error}
}

/** 数据：本次等待的到达时刻与短租期；算法：独占创建自有票据并保持描述符，不覆盖其他等待者。 */
async function createIntakeWaiter(directory: string, arrived: number, expires: number): Promise<IntakeWaiter> {
  await assertIntakePath(directory)
  const name = String(arrived).padStart(16, '0') + '-' + String(expires).padStart(16, '0') + '-' + randomUUID() + '.json', path = resolve(directory, name)
  const handle = await open(path, 'wx')
  let identity: Stats | undefined
  try {
    identity = await handle.stat()
    await handle.writeFile(JSON.stringify({_locked: false, pid: process.pid, arrived, deadline: expires}))
    return {handle, identity, path, name, expires}
  } catch (error) {
    try {if (identity && await ownsIntakeLock(path, identity)) await unlink(path)} finally {await handle.close()}
    throw error
  }
}

/** 数据：仍打开的自有票据；算法：仅清理匹配的 inode，续期时失去所有权必须中止，退出时保留替换者。 */
async function closeIntakeWaiter(ticket: IntakeWaiter, requireOwned = false): Promise<void> {
  try {
    const owned = await ownsIntakeLock(ticket.path, ticket.identity)
    if (requireOwned && !owned) throw Error('Entry writer waiter ownership changed; retry without removing shared locks')
    if (owned) await unlink(ticket.path)
  } finally {await ticket.handle.close()}
}

/** 数据：带有到期时间的排队文件名；算法：按到达顺序让仍在预算内的首项尝试原排他锁，过期项只忽略、不删除。 */
async function intakeLockTurn(directory: string, own: string, now: number): Promise<boolean> {
  const names = await readdir(directory)
  if (!names.includes(own)) throw Error('Entry writer waiter disappeared; retry without removing shared locks')
  const live = names.filter(name => {
    const match = /^(\d{16})-(\d{16})-[a-f0-9-]{36}\.json$/.exec(name)
    if (!match) return false
    const start = Number(match[1]), end = Number(match[2])
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= now && end > now && end > start && end - start <= maximumLockWaitMs
  }).sort()
  return live[0] === own
}

/** 数据：持有者身份；算法：完整写入临时 inode 后独占发布锁，进程中断时不会留下空锁。 */
async function openIntakeLock(path: string, content?: string): Promise<FileHandle> {
  if (content === undefined) return open(path, 'wx')
  const temporary = path + '.' + randomUUID() + '.tmp'
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(content)
    await link(temporary, path)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  } finally {await unlink(temporary)}
}

/** 数据：跨语言共享锁及等待预算；算法：有等待预算者按到达顺序排队，最终仍排他创建原锁并核对身份，只清理自己的文件。 */
export async function withIntakeFileLock<T>(path: string, operation: (assertOwned: () => Promise<void>) => Promise<T>, waitMs = 0, owner?: object): Promise<T> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > maximumLockWaitMs) throw Error('invalid lock wait budget')
  await assertIntakePath(path)
  await mkdir(dirname(path), { recursive: true })
  let handle: FileHandle | undefined, identity: Stats | undefined, ticket: IntakeWaiter | undefined
  const content = JSON.stringify({_locked: false, pid: process.pid, ...owner})
  const arrived = Date.now(), deadline = arrived + waitMs, directory = path + '.waiters'
  const busy = () => new Error('Entry writer is busy: ' + path + '; retry the same command after the active writer finishes. Do not delete, rename or overwrite shared locks or transaction files.')
  try {
    if (waitMs) {
      await assertIntakePath(directory); await mkdir(directory, {recursive: true}); await assertIntakePath(directory)
      ticket = await createIntakeWaiter(directory, arrived, Math.min(deadline, Date.now() + waiterLeaseMs))
    }
    while (!handle) {
      if (waitMs && Date.now() >= deadline) throw busy()
      let turn = true
      if (ticket) {
        await assertIntakePath(directory)
        // 保留原到达顺序，约每五秒发布新租期，再按 inode 清理旧票据。总等待预算保持独立。
        if (ticket.expires < deadline && Date.now() >= ticket.expires - 10000) {
          const previous = ticket
          ticket = await createIntakeWaiter(directory, arrived, Math.min(deadline, Date.now() + waiterLeaseMs))
          await closeIntakeWaiter(previous, true)
        }
        turn = await intakeLockTurn(directory, ticket.name, Date.now())
        if (turn && !await ownsIntakeLock(ticket.path, ticket.identity)) throw Error('Entry writer waiter ownership changed; retry without removing shared locks')
      }
      if (turn) {
        try {handle = await openIntakeLock(path, owner === undefined ? undefined : content)}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error}
      }
      if (handle) break
      if (Date.now() >= deadline) throw busy()
      await delay(Math.min(100, deadline - Date.now()))
      await assertIntakePath(path)
    }
    identity = await handle.stat()
    /** 数据：当前锁身份；算法：提交前阻止失去锁的写入者继续发布。 */
    const assertOwned = async () => {if (!await ownsIntakeLock(path, identity!)) throw Error('Entry writer lock ownership changed: ' + path + '; write aborted. Do not remove shared locks; retry the original CLI command.')}
    if (owner === undefined) await handle.writeFile(content)
    await assertOwned()
    const result = await operation(assertOwned)
    await assertOwned()
    return result
  } finally {
    try {
      if (handle) {
        try {if (identity && await ownsIntakeLock(path, identity)) await unlink(path)}
        finally {await handle.close()}
      }
    } finally {
      if (ticket) await closeIntakeWaiter(ticket)
    }
  }
}

/** 数据：本机进程视图；算法：记录启动标识和 PID 命名空间，用于核对中断的运行。 */
export async function currentRunProcess() {
  if (process.platform !== 'linux') return
  try {
    const [boot, namespace, stat] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readlink('/proc/self/ns/pid'), readFile('/proc/self/stat', 'utf8'),
    ])
    const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    if (Number(stat.slice(0, stat.indexOf(' '))) === process.pid && /^\d+$/.test(started ?? '')) {
      return {boot: boot.trim(), namespace, pid: process.pid, uid: process.getuid!(), started}
    }
  } catch { /* 进程视图不可核对时保留现有状态。 */ }
}

/** 数据：运行所属进程；算法：仅在本机相同 PID 视图确认旧进程已经结束。 */
export async function runProcessExited(value: unknown): Promise<boolean> {
  if (!value || typeof value !== 'object') return false
  const recorded = value as Record<string, unknown>, local = await currentRunProcess()
  if (!local || recorded.boot !== local.boot || recorded.namespace !== local.namespace || recorded.uid !== local.uid
      || !Number.isSafeInteger(recorded.pid) || Number(recorded.pid) <= 0 || typeof recorded.started !== 'string'
      || !/^\d+$/.test(recorded.started)) return false
  try {
    const stat = await readFile('/proc/' + recorded.pid + '/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return /^\d+$/.test(fields[19] ?? '') && (fields[19] !== recorded.started || fields[0] === 'Z' || fields[0] === 'X')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** 数据：受管本地写锁；算法：保存完整进程身份，用内核锁串行验证并恢复已退出的持有者。 */
export async function withManagedProcessLock<T>(path: string, operation: (assertOwned: () => Promise<void>) => Promise<T>, waitMs = 0, guardDirectory?: string): Promise<T> {
  const runner = await currentRunProcess()
  const flock = runner && ['/usr/bin/flock', '/bin/flock'].find(existsSync)
  if (!flock) return withIntakeFileLock(path, operation, waitMs)
  assert(Number.isSafeInteger(waitMs) && waitMs >= 0 && waitMs <= maximumLockWaitMs, 'invalid lock wait budget')
  const guardPath = guardDirectory ? join(guardDirectory, intakeHash(resolve(path)) + '.guard') : path + '.guard'
  const deadline = performance.now() + waitMs
  await assertIntakePath(guardPath)
  await mkdir(dirname(guardPath), {recursive: true})
  const guard = await open(guardPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const identity = await guard.stat()
    assert(identity.isFile() && identity.uid === runner!.uid, 'invalid managed lock guard')
    const assertGuard = async () => {
      await assertIntakePath(guardPath)
      const current = await lstat(guardPath)
      assert(current.dev === identity.dev && current.ino === identity.ino, 'managed lock guard changed')
    }
    const remaining = Math.floor(deadline - performance.now())
    const code = await new Promise<number | null>((done, reject) => {
      const mode = remaining > 0 ? ['-w', (remaining / 1000).toFixed(3)] : ['-n']
      const child = spawn(flock, ['-E', '79', ...mode, '3'], {stdio: ['ignore', 'ignore', 'ignore', guard.fd]})
      child.once('error', reject); child.once('close', done)
    })
    assert(code !== 79, 'managed writer is busy: ' + path)
    assert(code === 0, 'could not acquire managed lock guard: ' + path)
    await assertGuard()
    const marker = await readIntakeFile(path, true, 16000)
    if (marker) {
      const stat = await lstat(path).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
      let recorded: unknown
      try {recorded = JSON.parse(marker.toString()).runner} catch { /* 旧版锁没有可核对的身份。 */ }
      if (stat?.uid === runner!.uid && await runProcessExited(recorded)) {
        const unchanged = await readIntakeFile(path, true, 16000)
        const current = await lstat(path).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
        if (unchanged?.equals(marker) && current?.dev === stat.dev && current.ino === stat.ino) await unlink(path)
      }
    }
    return await withIntakeFileLock(path, assertMarker => withProcessLock(guard.fd, () => operation(async () => {
      await assertGuard()
      await assertMarker()
    })), Math.max(0, Math.floor(deadline - performance.now())), {runner})
  } finally {await guard.close()}
}

function acceptedIntakeIndex(bytes: Buffer): EntryIndex {
  const document = JSON.parse(bytes.toString('utf8'))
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
  const activeBytes = await readIntakeFile(resolve(root, 'data/entry-index.json'))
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
  const source = resolve(root, 'data/plugins')
  const { parse } = await import('yaml')
  const { parseCatalogEntry } = await import('../catalog/catalog.js')
  const preserved = new Set((await readdir(source)).filter(name => /^entry-intake-[a-f0-9]{24}\.yml$/.test(name)))
  // 数据：已接受决定及活动Catalog；算法：同时保留原文件名上的已验证更新，重建不能回退到旧安装定义。
  const decisions = await readIntakeFile(resolve(root, INTAKE_DECISIONS), true)
  if (decisions) {
    const ids = new Set(acceptedIntakeIndex(decisions).entries.map(entry => entry.install?.source).filter(Boolean))
    const catalog = JSON.parse((await readIntakeFile(resolve(root, 'data/catalog-index.json')))!.toString('utf8'))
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
