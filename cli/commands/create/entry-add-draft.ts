// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID, createHash} from 'node:crypto'
import {mkdir, writeFile, rename, unlink} from 'node:fs/promises'
import {basename, join, resolve} from 'node:path'
import {assertIntakePath, readIntakeFile, withIntakeFileLock} from '../../core/shared/fs-lock.js'
import {missingIndependentCheckReason} from './user-entry-independent-check.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {callOriginalEntryApi, originalEntryApiUrl, registerProducedEntries} from './entry-edit-cli.js'
import {defaultUserInventoryRoot} from '../../core/catalog/user-inventory.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {loadApiProfile} from '../inspect/api-config-cli.js'
import {capturePaperInput, parsePaperInput, researchPaperEntry, defaultPaperQuery, isPaperPluginDraft, type PaperInput} from './entry-add-paper.js'
import {entryAddReviewGuidance} from '../metaharness/guidance.js'

export interface ResearchSource {kind: 'paper' | 'repository' | 'documentation'; title: string; url: string; revision?: string}
export class EntryAddDraftOperationError extends Error {
  /** 数据：已保存草稿和失败原因；算法：保留续接编号，不丢失失败前的研究或提交状态。 */
  constructor(readonly draftId: string, cause: unknown) {super((cause instanceof Error ? cause.message : String(cause)).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\u0000-\u001f]/g, ' ').slice(0, 4000), {cause}); this.name = 'EntryAddDraftOperationError'}
}
export interface EntryAddDraft {
  _locked: boolean; schemaVersion: 1; kind: 'dsh-med-entry-add-draft'; draftId: string; revision: number; parentDraftId?: string
  query: string; searchQuery?: string; searchImprovement?: string; feedback: string[]; summary: string; sources: ResearchSource[]; input: unknown; missing: string[]
  apiUrl: string | null; status: 'research-needed' | 'awaiting-confirmation' | 'submitting' | 'submission-unknown' | 'production-incomplete' | 'produced'
  research: Array<{kind: 'caller-report' | 'installed-entry'; artifact: string; sha256: string}>
  materialFiles?: Array<{path: string; sha256: string}>
  materialPins: Array<{path: string; sha256: string}>; updatedAt: string; digest: string
  approvedDigest?: string; additionApprovedDigest?: string; receipt?: unknown; error?: string
  localInventory?: Awaited<ReturnType<typeof registerProducedEntries>>
  paper?: PaperInput
}
/** 数据：部署包路径；算法：固定保存可多轮续接的新增草稿，不使用调用者 cwd。 */
export const defaultEntryAddDirectory = (): string => resolve(defaultUserInventoryRoot(), 'drafts')
/** 数据：未知 JSON；算法：在外部结果边界约束为普通对象。 */
function object(value: unknown, label: string): Record<string, unknown> {assert(value && typeof value === 'object' && !Array.isArray(value), 'invalid ' + label); return value as Record<string, unknown>}
/** 数据：外部文本；算法：约束非空长度，拒绝 NUL。 */
function text(value: unknown, label: string, max = 20000): string {assert(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), 'invalid ' + label); return value.trim()}
/** 数据：草稿 ID；算法：只允许本地固定编号，不接受文件路径。 */
function draftId(value: string): string {assert(/^a-[a-f0-9]{20}$/.test(value), 'invalid add draft ID'); return value}
/** 数据：文件字节；算法：绑定真实材料和工具记录。 */
const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
/** 数据：完整草稿；算法：锁定状态不改变内容摘要，其他任何编辑均须重新审阅。 */
function bodyDigest(draft: EntryAddDraft): string {const {_locked: _lock, digest: _digest, ...body} = draft; return snapshotDigest(body)}
/** 数据：本轮要提交的准确内容；算法：将目标、query、反馈、来源和冻结材料绑定为确认编号。 */
export function entryAddReviewDigest(draft: EntryAddDraft): string {
  return snapshotDigest({draftId: draft.draftId, revision: draft.revision, query: draft.query, ...(draft.searchQuery ? {searchQuery:draft.searchQuery} : {}), feedback: draft.feedback, summary: draft.summary, sources: draft.sources, input: draft.input, missing: draft.missing, apiUrl: draft.apiUrl, research: draft.research, materialPins: draft.materialPins})
}
/** 数据：实际生产结果及其冻结材料；算法：最终添加确认绑定返回的 Entry，不能沿用生产前的批准。 */
export function entryAddAcceptanceDigest(draft: EntryAddDraft): string {
  return snapshotDigest({draftId: draft.draftId, revision: draft.revision, approvedDigest: draft.approvedDigest, receipt: draft.receipt, input: draft.input})
}
/** 数据：磁盘草稿；算法：校验身份、状态和全文摘要，未知提交结果不能恢复成待提交。 */
export function parseEntryAddDraft(raw: unknown): EntryAddDraft {
  const value = object(raw, 'add draft') as unknown as EntryAddDraft
  assert(typeof value._locked === 'boolean' && value.schemaVersion === 1 && value.kind === 'dsh-med-entry-add-draft' && Number.isSafeInteger(value.revision) && value.revision >= 1 && value.revision <= 1000, 'invalid add draft header')
  draftId(value.draftId); text(value.query, 'query', 1200)
  if (value.searchQuery !== undefined) text(value.searchQuery,'round search query',1200)
  if (value.searchImprovement !== undefined) text(value.searchImprovement,'search improvement',4000)
  if (value.parentDraftId !== undefined) assert(draftId(value.parentDraftId) !== value.draftId, 'draft cannot be its own parent')
  assert(Array.isArray(value.feedback) && value.feedback.length <= 100 && value.feedback.every(item => typeof item === 'string') && Array.isArray(value.sources) && Array.isArray(value.missing) && value.missing.every(item => typeof item === 'string') && Array.isArray(value.research) && Array.isArray(value.materialPins), 'invalid add draft fields')
  assert(['research-needed', 'awaiting-confirmation', 'submitting', 'submission-unknown', 'production-incomplete', 'produced'].includes(value.status) && bodyDigest(value) === value.digest, 'add draft content digest mismatch')
  if (value.materialFiles !== undefined) assert(Array.isArray(value.materialFiles) && value.materialFiles.length <= 1000 && value.materialFiles.every(file => file && typeof file.path === 'string' && !file.path.includes('\0') && /^[a-f0-9]{64}$/.test(file.sha256)), 'invalid material preview files')
  if (value.apiUrl) originalEntryApiUrl(value.apiUrl)
  if (value.paper !== undefined) parsePaperInput(value.paper)
  return value
}
/** 数据：单个草稿及其目录；算法：同目录原子替换自有文件，保留锁定文件与并发互斥。 */
async function saveDraft(directory: string, draft: EntryAddDraft): Promise<void> {
  assert(draft._locked === false, 'add draft is LOCKED; explicit permission is required to modify it')
  const target = join(directory, 'draft.json'), temporary = join(directory, '.' + randomUUID() + '.tmp')
  const previous = await readIntakeFile(target, true, 32 * 1024 * 1024)
  if (previous) {
    const current = parseEntryAddDraft(JSON.parse(previous.toString('utf8')))
    assert(current._locked === false, 'add draft became LOCKED during the operation; refusing to overwrite it')
    assert(current.digest === draft.digest, 'add draft changed outside the current operation; refusing to overwrite it')
  } else assert(draft.digest === '', 'add draft disappeared during the operation')
  draft.updatedAt = new Date().toISOString(); draft.digest = bodyDigest(draft); parseEntryAddDraft(draft)
  const content = JSON.stringify(draft, null, 2) + '\n'; assert(Buffer.byteLength(content) <= 32 * 1024 * 1024, 'add draft exceeds 32 MiB')
  await assertIntakePath(target)
  try {await writeFile(temporary, content, {flag: 'wx'}); await rename(temporary, target)}
  finally {await unlink(temporary).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})}
}
/** 数据：草稿编号；算法：只读有界状态并核对文件归属。 */
export async function loadEntryAddDraft(id: string, root = defaultEntryAddDirectory()): Promise<EntryAddDraft> {
  const bytes = await readIntakeFile(join(root, draftId(id), 'draft.json'), true, 32 * 1024 * 1024)
  assert(bytes, 'unknown add draft: ' + id)
  const value = parseEntryAddDraft(JSON.parse(bytes.toString('utf8'))); assert(value.draftId === id, 'draft identity differs from directory'); return value
}
/** 数据：论文或仓库引用；算法：保存真实 URL，仓库材料必须指明完整固定提交。 */
function researchSources(raw: unknown): ResearchSource[] {
  assert(Array.isArray(raw) && raw.length <= 200, 'research sources must be an array of at most 200 references')
  return raw.map(item => {
    const row = object(item, 'research source'), kind = row.kind
    assert(['paper', 'repository', 'documentation'].includes(String(kind)), 'invalid research source kind')
    const url = new URL(text(row.url, 'source URL', 4000)); assert(url.protocol === 'https:' && !url.username && !url.password || ['paper', 'documentation'].includes(String(kind)) && /^urn:sha256:[a-f0-9]{64}$/.test(url.href), 'research source needs HTTPS or a supplied document SHA-256')
    if (kind === 'repository') assert(typeof row.revision === 'string' && /^[a-f0-9]{40}$/.test(row.revision), 'repository source needs a full immutable revision')
    return {kind: kind as ResearchSource['kind'], title: text(row.title, 'source title', 1000), url: url.href, ...(typeof row.revision === 'string' ? {revision: row.revision} : {})}
  })
}
/** 数据：待生产材料；算法：将实际文件/URL冻结成内联正文，避免确认后重新读取变化内容。 */
async function freezeMaterials(value: unknown, pins: EntryAddDraft['materialPins'], depth = 0, budget = {bytes: 0}): Promise<unknown> {
  assert(depth < 16, 'material nesting exceeds 16')
  if (Array.isArray(value)) {assert(value.length <= 200, 'too many production materials'); const result: unknown[] = []; for (const item of value) result.push(await freezeMaterials(item, pins, depth + 1, budget)); return result}
  if (typeof value === 'string') {if (/^https?:\/\/\S+$/.test(value.trim())) return freezeMaterials({url: value.trim()}, pins, depth + 1, budget); const content = text(value, 'material text', 8 * 1024 * 1024); budget.bytes += Buffer.byteLength(content); assert(budget.bytes <= 8 * 1024 * 1024, 'production input exceeds 8 MiB'); return content}
  const row = object(value, 'production material')
  if (typeof row.path === 'string' && Object.keys(row).length === 1) {
    const path = resolve(row.path), bytes = (await readIntakeFile(path, false, 8 * 1024 * 1024))!
    budget.bytes += bytes.length; assert(budget.bytes <= 8 * 1024 * 1024, 'production input exceeds 8 MiB')
    const content = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes), filename = basename(path)
    assert(/^[A-Za-z0-9_.-]+$/.test(filename), 'material filename must use letters, numbers, dot, underscore or hyphen')
    pins.push({path, sha256: sha(bytes)}); return {filename, content}
  }
  if (typeof row.url === 'string' && Object.keys(row).length === 1) {
    const url = new URL(row.url); assert((url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) && !url.username && !url.password, 'invalid material URL')
    const target = url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40}\//.test(url.pathname) ? 'https://raw.githubusercontent.com/' + url.pathname.slice(1).replace('/blob/', '/') : url.href
    const response = await fetch(target, {redirect: 'error', signal: AbortSignal.timeout(30000)})
    assert(response.ok && response.body, 'research material HTTP ' + response.status)
    const chunks: Uint8Array[] = []; let bytes = 0
    for await (const chunk of response.body) {bytes += chunk.length; assert(bytes + budget.bytes <= 8 * 1024 * 1024, 'research material exceeds 8 MiB'); chunks.push(chunk)}
    budget.bytes += bytes
    const content = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(Buffer.concat(chunks))
    return [{filename: 'source-' + sha(content).slice(0, 16) + '.txt', content}, '冻结来源：' + url.href + '；SHA256：' + sha(content)]
  }
  assert(Object.keys(row).every(key => ['filename', 'content'].includes(key)) && typeof row.filename === 'string' && !['.', '..'].includes(row.filename) && /^[A-Za-z0-9_.-]+$/.test(row.filename), 'draft input requires explicit file, URL or filename/content materials')
  text(row.content, 'material content', 8 * 1024 * 1024)
  const content = row.content as string; budget.bytes += Buffer.byteLength(content); assert(budget.bytes <= 8 * 1024 * 1024, 'production input exceeds 8 MiB')
  return {filename: row.filename, content}
}
/** 数据：冻结后的材料；算法：仅用途或 query 文本不能充当可复用载体。 */
function hasCarrier(value: unknown): boolean {return Array.isArray(value) ? value.some(hasCarrier) : !!value && typeof value === 'object' && typeof (value as Record<string, unknown>).filename === 'string'}
/** 数据：Agent/Entry 的研究结果；算法：归档来源和说明，冻结要提交的真实载体，保留缺项供下一轮补充。 */
async function applyResearch(draft: EntryAddDraft, raw: unknown): Promise<void> {
  const row = object(raw, 'research reply'); draft.summary = text(row.summary, 'research summary'); draft.sources = researchSources(row.sources)
  assert(Array.isArray(row.missing) && row.missing.every(item => typeof item === 'string'), 'research reply requires missing array')
  draft.missing = [...row.missing as string[]]; draft.input = null; draft.materialPins = []
  if (row.input !== undefined && row.input !== null) {
    draft.input = await freezeMaterials(row.input, draft.materialPins)
    if (!hasCarrier(draft.input)) draft.missing.push('需要真实源码、指南或 Paper2Agent/现有 Entry 生成的可复用载体')
  } else draft.missing.push('需要 API input 的真实材料')
  if (!draft.sources.length && row.route !== 'existing') draft.missing.push('需要实际论文、开源仓库或文档的来源引用')
  assert(Buffer.byteLength(JSON.stringify(draft.input)) <= 8 * 1024 * 1024, 'production input exceeds 8 MiB')
  draft.status = draft.missing.length ? 'research-needed' : 'awaiting-confirmation'
}
/** 数据：冻结的研究材料及版本；算法：将实际文件另存为审阅副本，不覆盖旧版本或符号链接。 */
async function saveMaterialFiles(draft: EntryAddDraft, directory: string): Promise<void> {
  const files = new Map<string, string>()
  for (const item of [draft.input].flat(16)) {
    if (!item || typeof item !== 'object' || !('filename' in item) || !('content' in item)) continue
    const name = String(item.filename), content = String(item.content)
    assert(/^[A-Za-z0-9_.-]+$/.test(name) && !['.', '..'].includes(name), 'invalid material filename')
    assert(!files.has(name) || files.get(name) === content, 'conflicting material filename: ' + name)
    files.set(name, content)
  }
  assert(files.size <= 1000, 'too many material preview files')
  if (!files.size) {delete draft.materialFiles; return}
  const root = join(directory, 'materials', 'revision-' + draft.revision)
  await assertIntakePath(root); await mkdir(root, {recursive: true})
  draft.materialFiles = []
  for (const [name, content] of files) {
    const path = join(root, name), previous = await readIntakeFile(path, true, 8 * 1024 * 1024)
    assert(!previous || previous.equals(Buffer.from(content)), 'material preview changed: ' + name)
    if (!previous) await writeFile(path, content, {flag: 'wx'})
    draft.materialFiles.push({path, sha256: sha(content)})
  }
}
export function inspectFormalEntryAction(id: string) {
  return {action: 'inspect-entry', args: ['inspect', id], description: '读取当前 Entry，确认仍为可检索 Formal 后接入 Harness。'}
}

/** 数据：草稿、回执及实际检查；算法：区分登记完成与准入通过，返回宿主可继续调用的结构化动作。 */
function view(draft: EntryAddDraft) {
  const analysisFile = [draft.input].flat(16).find((item): item is {filename: string; content: string} => !!item && typeof item === 'object' && 'filename' in item && item.filename === 'mechanisms.json' && 'content' in item && typeof item.content === 'string')
  const mechanisms = draft.paper?.mode === 'mechanisms' && analysisFile ? JSON.parse(analysisFile.content) : undefined
  const completed = draft.status === 'produced' && draft.localInventory?.status === 'added' && 'entryIds' in draft.localInventory && draft.localInventory.entryIds.length > 0
  const local = draft.localInventory, inventory = local?.status === 'added' && 'entryIds' in local ? local : undefined
  const digest = draft.status === 'produced' ? entryAddAcceptanceDigest(draft) : entryAddReviewDigest(draft)
  const ready = !!completed && !!inventory && !('verificationError' in inventory) && (inventory.entryIds ?? []).every(id =>
    inventory.installationChecks?.some(row => row.entryId === id && row.trust === 'formal' && row.check.status === 'passed') ||
    (draft.receipt as {reuseEntryIds?: string[]})?.reuseEntryIds?.includes(id) && inventory.reusedEntryIds?.includes(id))
  const status = ready ? 'ready' : completed ? 'verification-required' : local?.status === 'registration-blocked' ? 'registration-blocked'
    : draft.status === 'produced' ? 'review-required' : draft.status === 'awaiting-confirmation' ? 'production-review-required'
    : ['submitting', 'submission-unknown'].includes(draft.status) ? 'recovery-required' : draft.status
  const nextActions: Array<{action: string; args: string[]; description: string; input?: string}> = []
  for (const row of inventory?.installationChecks ?? []) {
    if (row.check.status === 'failed' && row.check.reason === missingIndependentCheckReason(row.entryId)) {
      nextActions.push({action: 'bind-independent-check', args: ['check', '--scope', 'entry', '--id', row.entryId, '--checks'],
        input: '追加独立宿主检查文件路径。', description: '绑定外部验收标准，执行安装、真实行为及完整回合检查。'})
    }
  }
  if (!ready && (draft.status === 'produced' || draft.status === 'awaiting-confirmation' && !!draft.apiUrl)) {
    const args = ['create', 'build', '--draft', draft.draftId, '--accept', digest]
    nextActions.push({
      action: completed ? 'retry-checks' : draft.status === 'produced' ? 'accept' : 'produce', args,
      description: completed ? '排除检查失败原因后重试准入，不重复生成。' : draft.status === 'produced' ? '确认本次 Entry，登记并执行准入检查。' : '确认生产材料，返回实际 Entry 后重新审阅。'
    })
    if (draft.status === 'produced' && isPaperPluginDraft(draft)) {
      nextActions.push({
        action: 'accept-with-repair',
        args: [...args, '--repair', '--checks'],
        input: '在 args 末尾追加已审阅的独立验收文件路径。',
        description: '采纳并执行准入检查。遇到可修复的实现问题时，每个论文 Plugin 默认最多修复五轮，通过即结束。',
      })
    }
  }
  if (!ready && status !== 'recovery-required') nextActions.push({action: 'revise', args: ['create', 'revise', '--draft', draft.draftId, '--feedback'], input: '在 args 末尾追加具体修改意见字符串。', description: '继承冻结材料和角色，保留原稿并生成子草稿。'})
  if (ready) for (const id of inventory!.entryIds ?? []) nextActions.push(inspectFormalEntryAction(id))
  return {completed, ready, status, inventoryRoot: defaultUserInventoryRoot(), nextActions, ...(mechanisms ? {mechanisms} : {}), materialFiles: draft.materialFiles ?? [], resumeCommand: 'sagemed-cli create draft --draft ' + draft.draftId, draft,
    review: {revision: draft.revision, digest, phase: draft.status === 'produced' ? 'add' : 'produce', guidance: entryAddReviewGuidance, entries: draft.status === 'produced' ? (draft.receipt as {entries?: unknown[]})?.entries ?? [] : [], request: draft.status !== 'produced' && draft.apiUrl ? {method: 'POST', url: new URL('/entries/produce', draft.apiUrl).href, body: {input: draft.input}} : null},
    next: ready ? '本次准入通过。读取当前 Formal Entry 后可接入 Harness，任务效果需另行验证。' : completed ? 'Entry 已登记，但准入尚未通过。检查 installationChecks/verificationError，修复后重试检查或生成新稿。' : draft.status === 'produced' ? '审阅实际 Entry 后使用 --accept 确认当前摘要，或 --feedback 提出修改。登记失败时先排除原因，复用原稿重试。' : draft.status === 'awaiting-confirmation' ? '审阅来源、材料和 API 请求，使用 --accept 仅确认生产。返回实际 Entry 后重新审阅并采纳。缺少服务配置时先配置。' : status === 'recovery-required' ? '生产结果未知，停止并报告，核查服务回执前禁止重复生产。' : '查看研究记录、错误与缺项，使用 --feedback 提出具体改进并生成新稿。'}
}
export type EntryAddDraftView = ReturnType<typeof view>
/** 数据：父草稿及具体改进意见；算法：冻结父版本，累积反馈并继承材料，在原生成链路中新建子草稿。 */
export async function reviseEntryAddDraft(id: string, feedback: string): Promise<EntryAddDraftView> {
  const reason = text(feedback, 'feedback'), parent = await loadEntryAddDraft(id)
  assert(!['submitting', 'submission-unknown'].includes(parent.status), 'production result is unknown; inspect the saved receipt before revising')
  const options = new Map([['--parent-draft', parent.draftId], ['--feedback', [...parent.feedback, reason].join('\n').slice(-19000)]])
  if (parent.apiUrl) options.set('--api-url', parent.apiUrl)
  return entryAddQueryCommand([parent.query], options, false)
}
/** 数据：add 的 query、草稿、多轮反馈及确认；算法：调研和审阅先落盘，只有确认当前摘要才调用生产 API。 */
export async function entryAddDraftCommand(queries: string[], options: Map<string, string>, apply: boolean, root = defaultEntryAddDirectory(), researcher?: (draft: EntryAddDraft) => Promise<unknown>, admissionChecks?: Buffer) {
  assert(options.has('--draft') ? !queries.length : queries.length === 1, 'provide one quoted query or --draft ID')
  assert(apply ? options.has('--draft') && options.has('--confirm') && !['--feedback', '--research', '--input', '--api-url'].some(key => options.has(key)) : !options.has('--confirm'), 'confirmation requires --draft ID --confirm DIGEST --apply without edits')
  const id = options.has('--draft') ? draftId(options.get('--draft')!) : 'a-' + randomUUID().replaceAll('-', '').slice(0, 20)
  const parent = options.has('--parent-draft') ? await loadEntryAddDraft(options.get('--parent-draft')!, root) : undefined
  assert(!parent || !options.has('--draft') && parent.query === queries[0]?.trim(), 'retry must keep its parent query')
  const directory = join(resolve(root), id); await assertIntakePath(directory)
  if (options.has('--draft')) await loadEntryAddDraft(id, root)
  else {text(queries[0], 'query', 1200); await mkdir(directory, {recursive: true})}
  return withIntakeFileLock(join(directory, '.draft.lock'), async () => {
    const draft: EntryAddDraft = options.has('--draft') ? await loadEntryAddDraft(id, root) : {_locked: false, schemaVersion: 1, kind: 'dsh-med-entry-add-draft', draftId: id, revision: 1, query: queries[0]!.trim(), feedback: [], summary: '', sources: [], input: null, missing: ['需要调研真实论文或开源仓库，并整理 API 材料'], apiUrl: null, status: 'research-needed', research: [], materialPins: [], updatedAt: '', digest: '', ...(parent ? {parentDraftId:parent.draftId} : {})}
    if (!options.has('--draft')) {
      const paper = options.has('--paper-input') ? parsePaperInput(JSON.parse(options.get('--paper-input')!)) : parent?.paper
      if (paper) draft.paper = structuredClone(paper)
    }
    if (apply) {
      const confirmation = options.get('--confirm')!
      if (['produced', 'production-incomplete'].includes(draft.status)) {
        if (draft.status === 'production-incomplete') {assert(confirmation === draft.approvedDigest, 'confirmation differs from the submitted draft'); return view(draft)}
        assert(confirmation === entryAddAcceptanceDigest(draft), 'review the actual produced Entries and confirm their current digest before adding')
        const previousChecks = draft.localInventory && 'installationChecks' in draft.localInventory ? draft.localInventory.installationChecks : undefined
        if (admissionChecks || draft.localInventory?.status !== 'added' || (!previousChecks?.length && !('reusedEntryIds' in draft.localInventory && draft.localInventory.reusedEntryIds.length)) || previousChecks?.some(row => row.check.status !== 'passed')) {
          await (await import('./entry-compose.js')).assertAutomaticCompositionCurrent(draft.query, draft.receipt)
          for (const file of draft.materialFiles ?? []) assert(sha((await readIntakeFile(file.path, false, 8 * 1024 * 1024))!) === file.sha256, 'material preview changed; review the frozen draft before adding')
          assert(draft._locked === false, 'add draft is LOCKED; cannot retry registration'); draft.additionApprovedDigest = confirmation; draft.localInventory = await registerProducedEntries(draft.receipt, draft.input, draft.paper ? 'paper' : 'production-api', admissionChecks); await saveDraft(directory, draft)}
        return view(draft)
      }
      assert(draft._locked === false && draft.status === 'awaiting-confirmation' && !draft.missing.length && draft.input && draft.apiUrl, 'draft is not ready for submission')
      assert(confirmation === entryAddReviewDigest(draft), 'confirmation is stale; review the current draft revision')
      for (const research of draft.research) assert(sha((await readIntakeFile(research.artifact, false, 32 * 1024 * 1024))!) === research.sha256, 'research evidence changed; review the draft again')
      for (const pin of draft.materialPins) assert(sha((await readIntakeFile(pin.path, false, 8 * 1024 * 1024))!) === pin.sha256, 'research material changed; prepare and review it again')
      const tokenName = options.get('--token-env') ?? process.env.DSH_MED_ENTRY_API_TOKEN_ENV
      if (tokenName) assert(/^[A-Z][A-Z0-9_]*$/.test(tokenName) && process.env[tokenName], 'token environment reference is invalid or unset')
      draft.approvedDigest = confirmation; draft.status = 'submitting'; await saveDraft(directory, draft)
      try {
        draft.receipt = await callOriginalEntryApi(draft.apiUrl, 'produce', draft.input, tokenName ? process.env[tokenName] : undefined)
        const receipt = object(draft.receipt, 'production receipt')
        draft.status = Array.isArray(receipt.entries) && receipt.entries.length > 0 && Array.isArray(receipt.missing) && receipt.missing.length === 0 ? 'produced' : 'production-incomplete'
      }
      catch (error) {draft.status = 'submission-unknown'; draft.error = error instanceof Error ? error.message : String(error); await saveDraft(directory, draft); throw error}
      await saveDraft(directory, draft); new my_logger('entry_add').info('produced', {draftId: id, revision: draft.revision}); return view(draft)
    }
    const mutate = !!researcher && draft.status === 'research-needed' || !options.has('--draft') || ['--feedback', '--research', '--input', '--api-url'].some(key => options.has(key))
    if (!mutate) return view(draft)
    assert(draft._locked === false && !['submitting', 'submission-unknown', 'production-incomplete', 'produced'].includes(draft.status), 'draft is locked or already submitted; start a new query')
    if (options.has('--draft')) draft.revision++
    if (options.has('--feedback')) {assert(draft.feedback.length < 100, 'too many draft rounds'); draft.feedback.push(text(options.get('--feedback'), 'feedback')); draft.input = null; draft.materialPins = []; delete draft.materialFiles; draft.status = 'research-needed'; draft.missing = ['新反馈需要重新整理并审阅材料']}
    const apiUrl = options.get('--api-url') ?? draft.apiUrl ?? process.env.DSH_MED_ENTRY_API_URL
    if (apiUrl) draft.apiUrl = originalEntryApiUrl(apiUrl).origin
    await saveDraft(directory, draft)
    if (options.has('--research') || researcher) {
      try {
        const artifact = join(directory, 'research-' + randomUUID() + '.json')
        const raw: unknown = options.has('--research') ? JSON.parse((await readIntakeFile(resolve(options.get('--research')!), false, 16 * 1024 * 1024))!.toString('utf8')) : await researcher!(draft)
        await applyResearch(draft, raw)
        await writeFile(artifact, JSON.stringify({_locked: false, kind: 'caller-research-report', report: raw}, null, 2) + '\n', {flag: 'wx'})
        draft.research.push({kind: 'caller-report', artifact, sha256: sha((await readIntakeFile(artifact))!)})
        const report = object(raw, 'research report')
        if (researcher && !options.has('--research') && report.receipt && !draft.missing.length) {
          const receipt = object(report.receipt, 'generated Skill receipt')
          const allowed = draft.paper ? ['skill', 'mcp', 'dsh-plugin'] : ['skill', 'mcp']
          assert(Array.isArray(receipt.entries) && receipt.entries.length > 0 && (draft.paper || object(receipt.entries[0], 'generated Skill').type === 'skill') && receipt.entries.every(entry => allowed.includes(String(object(entry, 'generated Entry').type))) && Array.isArray(receipt.missing) && receipt.missing.length === 0, 'automatic intake requires supported actual entries without missing fields')
          draft.approvedDigest = entryAddReviewDigest(draft); draft.receipt = receipt; draft.status = 'produced'
        } else if (researcher && !options.has('--research') && report.route === 'existing' && report.receipt) {
          draft.approvedDigest = entryAddReviewDigest(draft); draft.receipt = report.receipt; draft.status = 'produced'
        }
        delete draft.error
      } catch (error) {
        draft.status = 'research-needed'
        draft.error = (error instanceof Error ? error.message : String(error)).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\u0000-\u001f]/g, ' ').slice(0, 4000)
        await saveDraft(directory, draft)
        throw error
      }
    }
    if (options.has('--input')) {
      assert(draft.sources.length && draft.research.length, 'provide research references before preparing API materials')
      await applyResearch(draft, {summary: draft.summary, sources: draft.sources, missing: draft.missing, input: JSON.parse((await readIntakeFile(resolve(options.get('--input')!), false, 8 * 1024 * 1024))!.toString('utf8'))})
    }
    if (draft.input) await saveMaterialFiles(draft, directory)
    await saveDraft(directory, draft); new my_logger('entry_add').info('draft', {draftId: id, revision: draft.revision, status: draft.status}); return view(draft)
  }).catch(async error => {
    let saved = false
    try {saved = !!await readIntakeFile(join(directory, 'draft.json'), true, 32 * 1024 * 1024)} catch { /* 保留原错误，不把不存在的草稿称作可续接。 */ }
    if (saved) throw new EntryAddDraftOperationError(id, error)
    throw error
  })
}

/** 数据：query/续接参数及个人服务配置；算法：终端和 JSON 共用自动研究，仅明确提交才登记，已生成草稿只读续接。 */
export async function entryAddQueryCommand(queries: string[], options: Map<string, string>, apply: boolean, admissionChecks?: Buffer): Promise<EntryAddDraftView> {
  if (!queries.length && (options.has('--paper') || options.has('--paper-input')) && !options.has('--draft')) queries = [defaultPaperQuery]
  const effective = new Map(options)
  const saved = options.has('--draft') ? await loadEntryAddDraft(options.get('--draft')!) : undefined
  const submitted = saved && ['produced', 'submitting', 'submission-unknown', 'production-incomplete'].includes(saved.status)
  const parent = options.has('--parent-draft') ? await loadEntryAddDraft(options.get('--parent-draft')!) : undefined
  if (options.has('--paper') || options.has('--paper-input') || saved?.paper || parent?.paper) {
    if (options.has('--paper')) effective.set('--paper-input', JSON.stringify(await capturePaperInput(options)))
    if (apply) return entryAddDraftCommand(queries, effective, true, undefined, undefined, admissionChecks)
    if (saved?.status === 'produced' && saved.additionApprovedDigest && saved.localInventory?.status === 'added' && !options.has('--feedback')) return entryAddDraftCommand([], new Map([['--draft', saved.draftId], ['--confirm', entryAddAcceptanceDigest(saved)]]), true)
    return entryAddDraftCommand(queries, effective, false, undefined, submitted ? undefined : researchPaperEntry)
  }
  const explicitApi = options.get('--api-url') ?? process.env.DSH_MED_ENTRY_API_URL
  let api = explicitApi ?? saved?.apiUrl
  if (!submitted || apply) {
    try {
      const profile = await loadApiProfile('entry-service')
      if (!api && !apply) {api = profile.baseUrl; effective.set('--api-url', api)}
      if (api && originalEntryApiUrl(api).origin === originalEntryApiUrl(profile.baseUrl).origin && profile.keyEnv && !effective.has('--token-env') && !process.env.DSH_MED_ENTRY_API_TOKEN_ENV) effective.set('--token-env', profile.keyEnv)
    } catch (error) {if (!(error instanceof Error && error.message.startsWith('API 未配置'))) throw error}
  }
  if (apply) return entryAddDraftCommand(queries, effective, true, undefined, undefined, admissionChecks)
  if (saved?.status === 'produced' && saved.additionApprovedDigest && saved.localInventory?.status === 'added' && !options.has('--feedback')) {
    return entryAddDraftCommand([], new Map([['--draft', saved.draftId], ['--confirm', entryAddAcceptanceDigest(saved)]]), true)
  }
  const needsResearch = !saved || saved.status === 'research-needed' || options.has('--feedback')
  const researcher = !submitted && needsResearch && !options.has('--research') && !options.has('--input') ? async (draft: EntryAddDraft) => {
    if (api) {
      const tokenName = effective.get('--token-env') ?? process.env.DSH_MED_ENTRY_API_TOKEN_ENV
      if (tokenName) assert(/^[A-Z][A-Z0-9_]*$/.test(tokenName) && process.env[tokenName], 'token environment reference is invalid or unset')
      if (options.has('--search-query')) {
        draft.searchQuery = text(options.get('--search-query'),'round search query',1200)
        assert(draft.searchQuery.length >= 2,'round search query too short')
        draft.searchImprovement = '使用 metaharness 按具体缺口和已有能力改写的检索词'
      } else if (draft.feedback.length) {
        const refined = object(await callOriginalEntryApi(api!, 'research', {operation:'entry-search',query:draft.query,feedback:draft.feedback}, tokenName ? process.env[tokenName] : undefined),'refined search')
        draft.searchQuery = text(refined.query,'round search query',1200)
        assert(draft.searchQuery.length >= 2 && draft.searchQuery !== draft.query,'feedback must change the search query')
        draft.searchImprovement = text(refined.improvement,'search improvement',4000)
      } else draft.searchQuery = draft.query
      const check = await (await import('./entry-add-existing.js')).checkExistingEntries(draft.searchQuery)
      const existingEntries = check?.existingEntries.map(entry => ({id:entry.id,type:entry.type,name:entry.name,description:entry.description,capabilities:entry.capabilities.slice(0,12),trust:entry.trust,availability:entry.availability})) ?? []
      const report = object(await callOriginalEntryApi(api!, 'research', {query: draft.query, searchQuery:draft.searchQuery, feedback: draft.feedback, existingEntries}, tokenName ? process.env[tokenName] : undefined), 'automatic add result')
      if (report.route === 'existing') {
        const plan = object(report.composition, 'existing composition'), ids = plan.entryIds
        assert(Array.isArray(ids) && ids.length && ids.every(id => existingEntries.some(entry => entry.id === id)), '组合引用了未检索到的 Entry')
        await check!.assertCurrent()
        return (await import('./entry-compose.js')).automaticCompositionReport(draft.query, plan)
      }
      return report
    }
    if (options.has('--offline') || process.env.DSH_MED_OFFLINE === '1') {
      const check = await (await import('./entry-add-existing.js')).checkExistingEntries(draft.query)
      const list = check.existingEntries.slice(0, 5)
      if (list.length) return (await import('./entry-compose.js')).automaticCompositionReport(draft.query, {entryIds: [list[0]!.id], summary: '离线本地目录命中现有 Formal 组件：' + list[0]!.name, actions: ['使用现有 Formal 组件：' + list[0]!.id]})
      return {summary: '离线模式未找到匹配的现有 Formal 组件；请提供 --from <FILE> 或去掉 --offline 以检索公开文献与仓库。', sources: [], missing: ['离线目录无完全匹配组件，需提供本地文档或允许联网调研']}
    }
    const check = await (await import('./entry-add-existing.js')).checkExistingEntries(draft.query)
    const {localFallbackResearch} = await import('./paper2plugin/literature.js')
    const fb = await localFallbackResearch(draft.query, check.existingEntries)
    if (fb.materials.length) {
      draft.paper = {materials: fb.materials, mode: 'mechanisms'}
      return await researchPaperEntry(draft)
    }
    return {summary: fb.summary, sources: fb.sources.filter(s => s.kind !== 'paper' || s.url.startsWith('https://')), missing: ['未检索到可提取全文的开放论文或参考仓库；可用 --from <FILE|PMCID|URL> 指定具体材料']}
  } : undefined
  return entryAddDraftCommand(queries, effective, false, undefined, researcher)
}
