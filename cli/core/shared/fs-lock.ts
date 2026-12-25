// LOCKED: false
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {constants, existsSync, lstatSync, realpathSync} from 'node:fs'
import {createHash, randomUUID} from 'node:crypto'
import {link, lstat, mkdir, open, readFile, readlink, realpath, unlink, readdir} from 'node:fs/promises'
import type {FileHandle} from 'node:fs/promises'
import type {Stats} from 'node:fs'
import {dirname, isAbsolute, join, relative, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {gunzipSync} from 'node:zlib'
import {withProcessLock} from './process.js'

/** 数据：字节或文本；算法：生成固定 SHA-256 摘要，绑定请求、证据与发布基线。 */
export function intakeHash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 数据：维护者指定的路径；算法：拒绝任意层符号链接，避免经父目录逃逸。 */
export async function assertIntakePath(path: string, message?: string): Promise<void> {
  let full = resolve(path)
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

export const maximumLockWaitMs = 5400000

/** Raised only when the requested lock cannot be acquired within its wait budget. */
export class FileLockBusy extends Error {}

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

/** Publish only a complete file. A racing writer can never replace it. */
async function createIntakeFile(path: string, content?: string | Buffer): Promise<FileHandle> {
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

/** A repeat save of the same immutable artifact is idempotent. Always
 * compare the actual file before handing its location to another process. */
export async function saveImmutableIntake(path:string,content:Buffer) {
  await assertIntakePath(path)
  let handle:FileHandle
  try {handle=await createIntakeFile(path,content)}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error
    const prior=await readIntakeFile(path,false,content.length)
    if (!prior?.equals(content)) throw Error('immutable record differs from the saved bytes')
    return
  }
  await handle.close()
  const written=await readIntakeFile(path,false,content.length)
  if (!written?.equals(content)) throw Error('immutable record failed verification after writing')
}

/** 数据：跨语言共享锁及等待预算；算法：有等待预算者按到达顺序排队，最终仍排他创建原锁并核对身份，只清理自己的文件。 */
export async function withIntakeFileLock<T>(path: string, operation: (assertOwned: () => Promise<void>) => Promise<T>, waitMs = 0, owner?: object): Promise<T> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > maximumLockWaitMs) throw Error('invalid lock wait budget')
  await assertIntakePath(path)
  await mkdir(dirname(path), {recursive: true})
  let handle: FileHandle | undefined, identity: Stats | undefined, ticket: IntakeWaiter | undefined
  const content = JSON.stringify({_locked: false, pid: process.pid, ...owner})
  const arrived = Date.now(), deadline = arrived + waitMs, directory = path + '.waiters'
  const busy = () => new FileLockBusy('Entry writer is busy: ' + path + '; retry the same command after the active writer finishes. Do not delete, rename or overwrite shared locks or transaction files.')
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
        if (ticket.expires < deadline && Date.now() >= ticket.expires - 10000) {
          const previous = ticket
          ticket = await createIntakeWaiter(directory, arrived, Math.min(deadline, Date.now() + waiterLeaseMs))
          await closeIntakeWaiter(previous, true)
        }
        turn = await intakeLockTurn(directory, ticket.name, Date.now())
        if (turn && !await ownsIntakeLock(ticket.path, ticket.identity)) throw Error('Entry writer waiter ownership changed; retry without removing shared locks')
      }
      if (turn) {
        try {handle = await createIntakeFile(path, owner === undefined ? undefined : content)}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error}
      }
      if (handle) break
      if (Date.now() >= deadline) throw busy()
      await delay(Math.min(100, deadline - Date.now()))
      await assertIntakePath(path)
    }
    identity = await handle.stat()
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
export async function runProcessExited(value: unknown, runner?: Awaited<ReturnType<typeof currentRunProcess>>): Promise<boolean> {
  if (!value || typeof value !== 'object') return false
  const recorded = value as Record<string, unknown>, local = runner ?? await currentRunProcess()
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
    if (code === 79) throw new FileLockBusy('managed writer is busy: ' + path)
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
