// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'
import {mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink, writeFile} from 'node:fs/promises'
import {assertIntakePath, readIntakeFile, runProcessExited, withManagedProcessLock as withHarnessLock} from '../../core/shared/fs-lock.js'
export {currentRunProcess, withManagedProcessLock as withHarnessLock} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {identifier, manifestYaml, mechanismNames, mergeJson, object, parseManifest, parseHarnessReview, readManifestYaml, text, type HarnessManifest, type Json} from './manifest.js'

/** 数据：可选统一目录；算法：默认使用用户目录，所有命令不随工作目录改变存储位置。 */
export function harnessStoreRoot(root?: string): string {return resolve(root ?? process.env.DSH_MED_METAHARNESS_HOME ?? join(homedir(), '.dsh-med', 'metaharnesses'))}
/** 数据：Harness ID 与统一根目录；算法：只生成规范的直接子目录路径。 */
export function harnessDirectory(id: string, root?: string): string {return join(harnessStoreRoot(root), identifier(id))}
/** 数据：受管文件与可选提交检查；算法：独占写临时文件，检查后原子替换，拒绝符号链接。 */
export async function atomicWrite(path: string, contents: string | Uint8Array, beforeCommit?: () => Promise<void>): Promise<void> {
  await assertIntakePath(path)
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {await writeFile(temporary, contents, {flag: 'wx', mode: 0o600}); await beforeCommit?.(); await rename(temporary, path)}
  finally {await unlink(temporary).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})}
}
/** 数据：新声明；算法：独占创建统一目录，固定首版并写入当前声明，拒绝覆盖。 */
export async function createStoredHarness(manifest: HarnessManifest, root?: string): Promise<{manifest: HarnessManifest; path: string}> {
  const h = parseManifest(manifest); assert(h.revision === 1, 'new Harness must start at revision 1')
  const store = harnessStoreRoot(root), directory = harnessDirectory(h.id, root)
  await assertIntakePath(directory); await mkdir(store, {recursive: true})
  const contents = manifestYaml(h), path = join(directory, 'metaharness.yaml')
  const stage = await mkdtemp(join(store, '_new-harness-'))
  try {
    await mkdir(join(stage, 'revisions'))
    await writeFile(join(stage, 'revisions', '000001.yaml'), contents, {flag: 'wx', mode: 0o600})
    await writeFile(join(stage, 'metaharness.yaml'), contents, {flag: 'wx', mode: 0o600})
    await assertIntakePath(directory)
    // Earlier failed edits could leave an empty directory. Remove only an empty reservation.
    try {await rmdir(directory)} catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTEMPTY' || code === 'EEXIST') throw new Error('EEXIST: Harness already exists: ' + h.id, {cause: error})
      if (code !== 'ENOENT') throw error
    }
    try {await rename(stage, directory)} catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTEMPTY') throw new Error('EEXIST: Harness already exists: ' + h.id, {cause: error})
      throw error
    }
  } finally {await rm(stage, {recursive: true, force: true})}
  return {manifest: h, path}
}
/** 数据：ID 和期望修订；算法：读取统一目录并校验身份及版本，拒绝使用过期配置。 */
export async function loadStoredHarness(id: string, root?: string, expectedRevision?: number): Promise<HarnessManifest> {
  const bytes = (await readIntakeFile(join(harnessDirectory(id, root), 'metaharness.yaml'), false, 2 * 1024 * 1024))!
  const h = readManifestYaml(bytes.toString('utf8'))
  assert(h.id === id, 'Harness directory and ID differ')
  if (expectedRevision !== undefined) assert(h.revision === expectedRevision, 'Harness changed; read the current revision before editing')
  return h
}
/** 数据：运行指定的历史修订和可选摘要；算法：核对身份、版本与运行时绑定的声明。 */
export async function loadHarnessRevision(id: string, revision: number, root?: string, digest?: string): Promise<HarnessManifest> {
  assert(Number.isSafeInteger(revision) && revision >= 1, 'invalid archived Harness revision')
  const path = join(harnessDirectory(id, root), 'revisions', String(revision).padStart(6, '0') + '.yaml')
  const h = readManifestYaml((await readIntakeFile(path, false, 2 * 1024 * 1024))!.toString('utf8'))
  assert(h.id === id && h.revision === revision, 'archived Harness identity differs')
  if (digest !== undefined) assert(snapshotDigest(h) === digest, 'archived Harness digest differs from the run')
  return h
}

/** 数据：尚无终态的运行回执；算法：确认原写入进程退出后补记中断，保留原始记录。 */
export async function reconcileInterruptedRun(path: string, run: Record<string, unknown>, assertOwned: () => Promise<void>) {
  if (run.status !== 'running' || !await runProcessExited(run.runner)) return
  const interrupted = {...run, status: 'interrupted', interruptedAt: new Date().toISOString(), error: 'originating CLI process exited before saving a terminal result'}
  await atomicWrite(path, JSON.stringify(interrupted, null, 2) + '\n', async () => {
    await assertOwned()
    const latest = JSON.parse((await readIntakeFile(path, false, 4 * 1024 * 1024))!.toString())
    assert(snapshotDigest(latest) === snapshotDigest(run), 'run changed while reconciling interrupted state; retry')
  })
  return interrupted
}
/** 数据：外部机制补丁；算法：拒绝任意身份和来源修改，允许能力接入使用空机制补丁。 */
export function parseHarnessEdit(patch: unknown) {
  const update = structuredClone(object(patch, ['mechanisms', 'dsh', 'launch', 'outputs', 'task', 'pending', 'review', '_locked']))
  if ('_locked' in update) {assert(update._locked === false, 'locked edit file'); delete update._locked}
  if (update.mechanisms !== undefined) for (const m of Object.values(object(update.mechanisms, mechanismNames))) assert(!Object.hasOwn(object(m), 'entries'), 'select mechanism Entries with --add-entry/--remove-entry, not raw sources')
  if (update.task !== undefined) object(update.task, ['instructions'])
  if (update.review !== undefined && update.review !== null) parseHarnessReview(update.review)
  return update
}
/** 数据：机制补丁、修改理由及已读版本；算法：锁内合并并完整校验，保留不可变修订和变更依据。 */
export async function editStoredHarness(id: string, patch: unknown, options: {reason: string; expectedRevision: number; root?: string}): Promise<HarnessManifest> {
  const update = parseHarnessEdit(patch)
  assert(Object.keys(update).length > 0, 'empty Harness edit')
  return reviseStoredHarness(id, update, options)
}
/** 数据：经过业务层校验的修改；算法：统一执行乐观版本检查、完整协议校验与不可变历史保存。 */
export async function reviseStoredHarness(id: string, update: unknown, options: {reason: string; expectedRevision: number; root?: string}): Promise<HarnessManifest> {
  const reason = text(options.reason, 'edit reason'), directory = harnessDirectory(id, options.root)
  // The lock helper creates its parent. Check that the Harness exists before acquiring it.
  await loadStoredHarness(id, options.root, options.expectedRevision)
  return withHarnessLock(join(directory, '.write.lock'), async (assertOwned) => {
    const before = await loadStoredHarness(id, options.root, options.expectedRevision)
    const merged = mergeJson(before as unknown as Json, update as Json) as unknown as HarnessManifest
    // An explicitly supplied review is complete. Omitted optional checks must not survive from a prior revision.
    const suppliedReview = object(update).review
    if (suppliedReview !== undefined && suppliedReview !== null) merged.review = parseHarnessReview(suppliedReview)
    const mechanismEdits = object(update).mechanisms
    if (mechanismEdits !== undefined) for (const [name, value] of Object.entries(object(mechanismEdits))) {
      const change = object(value), key = name as keyof HarnessManifest['mechanisms'], next = merged.mechanisms[key]
      if (next && change.entries !== undefined && next.entryConfig) next.entryConfig = Object.fromEntries(Object.entries(next.entryConfig).filter(([id]) => next.entries?.some(e => e.entryId === id)))
      if (!next) continue // 完整协议校验统一报告未知机制。
      // 换实现时不把旧插件参数带给新插件。参数调整仍递归合并。
      if (change.plugin !== undefined && change.plugin !== before.mechanisms[key].plugin) {delete next.plugins; delete next.config; if (change.config !== undefined) next.config = change.config as NonNullable<typeof next.config>}
      if (change.plugins !== undefined && before.mechanisms[key].plugin !== undefined) {delete next.plugin; delete next.config; if (change.config !== undefined) next.config = change.config as NonNullable<typeof next.config>}
    }
    // 任务、选集或机制改变后，旧评估不能代表新配置。同一次 edit 可以提交更新后的完整评估。
    if (!Object.hasOwn(object(update), 'review') && ['task', 'environment', 'mechanisms', 'dsh', 'launch', 'outputs'].some(key =>
      snapshotDigest((merged as unknown as Record<string, unknown>)[key]) !== snapshotDigest((before as unknown as Record<string, unknown>)[key]))) merged.review = null
    const h = parseManifest(merged)
    assert(snapshotDigest(h) !== snapshotDigest(before), 'Harness edit has no effect')
    const revisions = join(directory, 'revisions')
    await assertIntakePath(revisions)
    const reserved = new Set((await readdir(revisions)).map(name => /^(\d+)\.(?:yaml|change\.json)$/.exec(name)?.[1]))
    // Keep interrupted writes as evidence. Only metaharness.yaml publishes a revision.
    do {h.revision++} while (reserved.has(String(h.revision).padStart(6, '0')))
    assert(Number.isSafeInteger(h.revision), 'Harness revision limit reached')
    h.provenance = {...before.provenance ?? {createdAt: new Date().toISOString(), selection: 'agent' as const, gaps: []}, updatedAt: new Date().toISOString(), reason}
    const contents = manifestYaml(h), revision = String(h.revision).padStart(6, '0')
    await assertOwned()
    await writeFile(join(revisions, revision + '.yaml'), contents, {flag: 'wx', mode: 0o600})
    await writeFile(join(revisions, revision + '.change.json'), JSON.stringify({_locked: false, fromRevision: before.revision, toRevision: h.revision, reason, patch: update, previousDigest: snapshotDigest(before), digest: snapshotDigest(h)}, null, 2) + '\n', {flag: 'wx', mode: 0o600})
    await atomicWrite(join(directory, 'metaharness.yaml'), contents, assertOwned)
    return h
  })
}
/** 数据：统一目录；算法：枚举已发布声明并验证各自身份，不扫描运行子目录。 */
export async function listStoredHarnesses(root?: string): Promise<Array<{id: string; revision: number; query: string; path: string}>> {
  const directory = harnessStoreRoot(root); await assertIntakePath(directory)
  let entries
  try {entries = await readdir(directory, {withFileTypes: true})} catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error}
  const rows = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('_')) continue
    assert(!entry.isSymbolicLink(), 'Harness store refuses symlinks')
    if (!entry.isDirectory()) continue
    const path = join(directory, entry.name, 'metaharness.yaml')
    const bytes = await readIntakeFile(path, true, 2 * 1024 * 1024)
    if (!bytes) continue
    const h = readManifestYaml(bytes.toString('utf8'))
    assert(h.id === entry.name, 'Harness directory and ID differ')
    rows.push({id: h.id, revision: h.revision, query: h.task.query, path})
  }
  return rows
}
