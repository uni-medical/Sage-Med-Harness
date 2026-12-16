// LOCKED: false
import {resourceHint} from '../../core/catalog/required-resources.js'
import {deliveryPlan, resolveTarget} from './paper2plugin/routing.js'
import {hasAssessedChoice} from './paper2plugin/assess-types.js'
import {autoReceipt, generationProgress, unassignedNeeds} from './entry-add-auto.js'
import {registerAuto} from './entry-auto-admission.js'
import {jointCheckView, jointPassed} from './paper2plugin/joint.js'
import {componentProgress, creationEndpoint} from './component-status.js'
import {mechanismProgress} from './entry-add-mechanisms.js'
import assert from 'node:assert/strict'
import {randomUUID, createHash} from 'node:crypto'
import {mkdir, writeFile, rename, unlink} from 'node:fs/promises'
import {basename, join, resolve} from 'node:path'
import {assertIntakePath, readIntakeFile, withIntakeFileLock} from '../../core/shared/fs-lock.js'
import {missingIndependentCheckReason} from './user-entry-independent-check.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {registerProducedEntries} from './entry-edit-cli.js'
import {defaultUserInventoryRoot} from '../../core/catalog/user-inventory.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {capturePaperInput, parsePaperInput, researchPaperEntry, defaultPaperQuery, isPaperPluginDraft, type PaperInput} from './entry-add-paper.js'
import {entryAddReviewGuidance} from '../metaharness/guidance.js'

export interface ResearchSource {kind: 'paper' | 'repository' | 'documentation'; title: string; url: string; revision?: string}
export class EntryAddDraftOperationError extends Error {
  /** 数据：已保存草稿和失败原因；算法：保留续接编号，不丢失失败前的研究状态。 */
  constructor(readonly draftId: string, cause: unknown) {super((cause instanceof Error ? cause.message : String(cause)).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\u0000-\u001f]/g, ' ').slice(0, 4000), {cause}); this.name = 'EntryAddDraftOperationError'}
}
export interface EntryAddDraft {
  _locked: boolean; schemaVersion: 1; kind: 'dsh-med-entry-add-draft'; draftId: string; revision: number; parentDraftId?: string
  query: string; searchQuery?: string; searchImprovement?: string; feedback: string[]; summary: string; sources: ResearchSource[]; input: unknown; missing: string[]
  status: 'research-needed' | 'produced'
  research: Array<{kind: 'caller-report' | 'installed-entry'; artifact: string; sha256: string}>
  materialFiles?: Array<{path: string; sha256: string}>
  materialPins: Array<{path: string; sha256: string}>; updatedAt: string; digest: string
  approvedDigest?: string; additionApprovedDigest?: string; receipt?: unknown; error?: string
  localInventory?: Awaited<ReturnType<typeof registerProducedEntries> | ReturnType<typeof registerAuto>>
  lastBuild?: {entryIds: string[]; formalEntryIds: string[]; jointCheck: import('./paper2plugin/joint.js').JointCheck; totalCount: number}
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
/** 数据：本轮冻结的研究上下文；算法：将目标、query、反馈、来源和冻结材料绑定为研究摘要。 */
export function entryAddReviewDigest(draft: EntryAddDraft): string {
  return snapshotDigest({draftId: draft.draftId, revision: draft.revision, query: draft.query, ...(draft.searchQuery ? {searchQuery:draft.searchQuery} : {}), feedback: draft.feedback, summary: draft.summary, sources: draft.sources, input: draft.input, missing: draft.missing, research: draft.research, materialPins: draft.materialPins})
}
/** 数据：实际生成结果及其冻结材料；算法：最终添加确认绑定返回的 Entry 与冻结材料哈希。 */
export function entryAddAcceptanceDigest(draft: EntryAddDraft): string {
  return snapshotDigest({draftId: draft.draftId, revision: draft.revision, approvedDigest: draft.approvedDigest, receipt: draft.receipt, input: draft.input})
}
/** 数据：磁盘草稿；算法：校验身份、状态和全文摘要。 */
export function parseEntryAddDraft(raw: unknown): EntryAddDraft {
  const value = object(raw, 'add draft') as unknown as EntryAddDraft
  assert(typeof value._locked === 'boolean' && value.schemaVersion === 1 && value.kind === 'dsh-med-entry-add-draft' && Number.isSafeInteger(value.revision) && value.revision >= 1 && value.revision <= 1000, 'invalid add draft header')
  draftId(value.draftId); text(value.query, 'query', 1200)
  if (value.searchQuery !== undefined) text(value.searchQuery,'round search query',1200)
  if (value.searchImprovement !== undefined) text(value.searchImprovement,'search improvement',4000)
  if (value.parentDraftId !== undefined) assert(draftId(value.parentDraftId) !== value.draftId, 'draft cannot be its own parent')
  assert(Array.isArray(value.feedback) && value.feedback.length <= 100 && value.feedback.every(item => typeof item === 'string') && Array.isArray(value.sources) && Array.isArray(value.missing) && value.missing.every(item => typeof item === 'string') && Array.isArray(value.research) && Array.isArray(value.materialPins), 'invalid add draft fields')
  assert(['research-needed', 'produced'].includes(value.status) && bodyDigest(value) === value.digest, 'add draft content digest mismatch')
  if (value.materialFiles !== undefined) assert(Array.isArray(value.materialFiles) && value.materialFiles.length <= 1000 && value.materialFiles.every(file => file && typeof file.path === 'string' && !file.path.includes('\0') && /^[a-f0-9]{64}$/.test(file.sha256)), 'invalid material preview files')
  if (value.paper !== undefined) parsePaperInput(value.paper)
  if (value.paper?.targetType === 'auto') autoReceipt(value)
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
/** 数据：待生成材料；算法：将实际文件/URL冻结成内联正文，避免确认后重新读取变化内容。 */
async function freezeMaterials(value: unknown, pins: EntryAddDraft['materialPins'], depth = 0, budget = {bytes: 0}): Promise<unknown> {
  assert(depth < 16, 'material nesting exceeds 16')
  if (Array.isArray(value)) {assert(value.length <= 200, 'too many production materials'); const result: unknown[] = []; for (const item of value) result.push(await freezeMaterials(item, pins, depth + 1, budget)); return result}
  if (typeof value === 'string') {if (/^https?:\/\/\S+$/.test(value.trim())) return freezeMaterials({url: value.trim()}, pins, depth + 1, budget); const content = text(value, 'material text', 16 * 1024 * 1024); budget.bytes += Buffer.byteLength(content); assert(budget.bytes <= 16 * 1024 * 1024, 'production input exceeds 16 MiB'); return content}
  const row = object(value, 'production material')
  if (typeof row.path === 'string' && Object.keys(row).length === 1) {
    const path = resolve(row.path), bytes = (await readIntakeFile(path, false, 16 * 1024 * 1024))!
    budget.bytes += bytes.length; assert(budget.bytes <= 16 * 1024 * 1024, 'production input exceeds 16 MiB')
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
    for await (const chunk of response.body) {bytes += chunk.length; assert(bytes + budget.bytes <= 16 * 1024 * 1024, 'research material exceeds 16 MiB'); chunks.push(chunk)}
    budget.bytes += bytes
    const content = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(Buffer.concat(chunks))
    return [{filename: 'source-' + sha(content).slice(0, 16) + '.txt', content}, '冻结来源：' + url.href + '；SHA256：' + sha(content)]
  }
  assert(Object.keys(row).every(key => ['filename', 'content'].includes(key)) && typeof row.filename === 'string' && !['.', '..'].includes(row.filename) && /^[A-Za-z0-9_.-]+$/.test(row.filename), 'draft input requires explicit file, URL or filename/content materials')
  text(row.content, 'material content', 16 * 1024 * 1024)
  const content = row.content as string; budget.bytes += Buffer.byteLength(content); assert(budget.bytes <= 16 * 1024 * 1024, 'production input exceeds 16 MiB')
  return {filename: row.filename, content}
}
/** 数据：冻结后的材料；算法：仅用途或 query 文本不能充当可复用载体。 */
function hasCarrier(value: unknown): boolean {return Array.isArray(value) ? value.some(hasCarrier) : !!value && typeof value === 'object' && typeof (value as Record<string, unknown>).filename === 'string'}
/** 数据：研究与生成结果；算法：归档来源和说明，冻结真实载体，保留缺项供下一轮补充。 */
async function applyResearch(draft: EntryAddDraft, raw: unknown): Promise<void> {
  const row = object(raw, 'research reply'); draft.summary = text(row.summary, 'research summary'); draft.sources = researchSources(row.sources)
  assert(Array.isArray(row.missing) && row.missing.every(item => typeof item === 'string'), 'research reply requires missing array')
  draft.missing = [...row.missing as string[]]; draft.input = null; draft.materialPins = []
  if (row.input !== undefined && row.input !== null) {
    draft.input = await freezeMaterials(row.input, draft.materialPins)
    if (!hasCarrier(draft.input)) draft.missing.push('需要真实源码、指南或现有 Entry 生成的可复用载体')
  } else if (row.route !== 'existing') draft.missing.push('需要可冻结的真实参考材料')
  if (!draft.sources.length && row.route !== 'existing') draft.missing.push('需要实际论文、开源仓库或文档的来源引用')
  assert(Buffer.byteLength(JSON.stringify(draft.input)) <= 16 * 1024 * 1024, 'production input exceeds 16 MiB')
  draft.status = 'research-needed'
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
    const path = join(root, name), previous = await readIntakeFile(path, true, 16 * 1024 * 1024)
    assert(!previous || previous.equals(Buffer.from(content)), 'material preview changed: ' + name)
    if (!previous) await writeFile(path, content, {flag: 'wx'})
    draft.materialFiles.push({path, sha256: sha(content)})
  }
}
export function inspectFormalEntryAction(id: string) {
  return {action: 'inspect-entry', args: ['inspect', id], description: '读取当前 Entry，确认仍为可检索 Formal 后接入 Harness。'}
}

/** 数据：草稿、回执及实际检查；算法：区分登记完成与准入通过，返回宿主可继续调用的结构化动作。 */
export function entryAddDraftView(draft: EntryAddDraft) {
  const analysisFile = [draft.input].flat(16).find((item): item is {filename: string; content: string} => !!item && typeof item === 'object' && 'filename' in item && item.filename === 'mechanisms.json' && 'content' in item && typeof item.content === 'string')
  // If a retry failed, keep the earlier evidence on disk without routing
  // the user to gaps from a previous, empty plan.
  const planningFailed = draft.status === 'research-needed' && Boolean(draft.error)
  const mechanisms = !planningFailed && draft.paper?.mode === 'mechanisms' && analysisFile ? JSON.parse(analysisFile.content) : undefined
  const receipt = planningFailed ? undefined : autoReceipt(draft)
  const auto = receipt && {...receipt, routingPlan:deliveryPlan(receipt.routingPlan, receipt.outcomes)}
  const generation = auto ? generationProgress(auto) : Array.isArray(mechanisms?.mechanisms) ? mechanismProgress(mechanisms.mechanisms) : undefined
  const completed = draft.status === 'produced' && draft.localInventory?.status === 'added' && 'entryIds' in draft.localInventory && draft.localInventory.entryIds.length > 0
  const local = draft.localInventory, inventory = local?.status === 'added' && 'entryIds' in local ? local : undefined
  const digest = draft.status === 'produced' ? entryAddAcceptanceDigest(draft) : entryAddReviewDigest(draft)
  const build = draft.lastBuild
  const progress = componentProgress(draft, auto)
  const {components, readyCount, totalCount} = progress
  const completePlan = (!generation || generation.generated === generation.planned) &&
    (!auto || !auto.routingPlan.pending.length && auto.outcomes.every(o => o.outcome === 'generated' || o.outcome === 'reuse'))
  const ready = completed && readyCount > 0 && readyCount === totalCount && completePlan &&
    (build ? jointPassed(build.jointCheck) && build.totalCount <= totalCount : !auto && totalCount === 1)
  const endpoint = creationEndpoint({ready, readyCount, totalCount, admissionStopped: Boolean(local || build)})
  const waiting = [...new Set(components.flatMap(c => c.missingResources ?? []))]
  const revisions = components.filter(c => c.revisionTarget === c.id)
  const pending = components.filter(c => c.status === 'candidate' && !c.revisionTarget)
  const initial = !local && !build
  const blockedReason = draft.error ?? (draft.status === 'research-needed' ? draft.missing[0] ||
    '没有可审阅的产物或复用方案' : undefined)
  const joint = build?.jointCheck
  const retryJoint = joint && !jointPassed(joint) && !joint.conflicts?.length
  const retryHint = retryJoint
    ? (joint.reason || '联合验收未完成') + '。核对 DSH 环境与必需工具的可见性，恢复后重验原稿。'
    : '恢复运行条件或必需依赖后，按原版本重验。'
  const nextActions: Array<{action: string; args: string[]; description: string; input?: string}> = []
  if (!totalCount && planningFailed && draft.paper) {
    nextActions.push({action:'retry-planning', args:['create','draft','--draft',draft.draftId],
      description:'原始材料可用且临时故障已排除时，使用同一草稿重试规划。缺材料时先补充来源。'})
  }
  if (auto) for (const component of revisions) {
    if (component.origin !== 'generated') continue
    nextActions.push({action:'revise', args:['create','revise','--draft',draft.draftId,'--target',component.id,'--feedback'],
      description:'修订 ' + component.id + ' 及其必需调用方，重新审阅后验收。原因 ' + component.reason,
      input:'追加要调整的绑定、安装名或实现，保留原验收条件。'})
  }
  for (const row of inventory?.installationChecks ?? []) {
    if (!pending.some(c => c.entryId === row.entryId)) continue
    if (!ready && row.check.status === 'failed' && row.check.reason === missingIndependentCheckReason(row.entryId)) {
      nextActions.push({action: 'bind-independent-check', args: ['install', 'verify', row.entryId, '--checks'],
        input: '追加独立宿主检查文件路径。', description: '绑定外部验收标准，执行安装、真实行为及完整回合检查。'})
    }
  }
  // Rerunning installation cannot supply an absent artifact.
  const allAvailable = totalCount > 0 && readyCount === totalCount
  if (!ready && draft.status === 'produced' && pending.length) {
    const args = ['create', 'build', '--draft', draft.draftId, '--accept', digest]
    nextActions.push({
      action: waiting.length ? 'configure-resources' : initial ? 'accept' : 'retry-checks', args,
      description: waiting.length ? resourceHint(waiting) : initial ? '确认本次 Entry，登记并执行准入检查。' : retryHint
    })
    if (auto) for (const item of auto.routingPlan.items) {
      const outcome = auto.outcomes.find(o => o.id === item.id)!
      if (outcome.outcome !== 'generated' || item.type === 'cli' || !pending.some(c => c.id === item.id)) continue
      if (local && 'targets' in local && local.targets.some(t => t.id === item.id &&
          (t.available || t.missingResources?.length && t.checksSha256))) continue
      nextActions.push({action: 'generate-checks', args: ['create', 'checks', '--draft', draft.draftId, '--target', item.id, '--out', item.id + '.mjs'],
        description: '审阅独立检查后，在 build 命令追加 --checks ' + item.id + '=' + item.id + '.mjs。'})
    }
    const repairable = initial || !retryJoint && pending.some(c =>
      !c.missingResources?.length && inventory?.installationChecks?.some(r =>
        r.entryId === c.entryId && r.check.status === 'failed'))
    if (auto && repairable) {
      const checks = auto.routingPlan.items.flatMap(item => {
        const target = auto.outcomes.find(o => o.id === item.id)
        if (target?.outcome !== 'generated' || !['skill','dsh-plugin'].includes(item.type)) return []
        return ['--checks', item.id + '=' + item.id + '.mjs']
      })
      nextActions.push({action:'accept-with-repair', args:[...args, '--repair', ...checks],
        description:checks.length ? '核对每项检查文件路径和内容，再按原条件验收。每项最多重验 10 次。'
          : '按固定版本安装并核对启动结果。仅在临时故障时重试，每项最多重验 10 次。'})
    } else if (!auto && repairable && isPaperPluginDraft(draft)) {
      nextActions.push({
        action: 'accept-with-repair',
        args: [...args, '--repair', '--checks'],
        input: '在 args 末尾追加已审阅的独立验收文件路径。',
        description: '采纳并执行准入检查。遇到可修复的实现问题时，每个论文 Plugin 默认最多修复十轮，通过即结束。',
      })
    }
  }
  const gaps = auto?.outcomes.filter(o => ['skip','failed','blocked'].includes(o.outcome)) ?? []
  if (!ready && auto) for (const gap of gaps) {
    // A changed type or a missing prerequisite needs replanning. A failed
    // implementation can be revised while keeping its successful peers.
    if (gap.outcome !== 'failed') continue
    nextActions.push({action:'revise', args:['create','revise','--draft',draft.draftId,'--target',gap.id,'--feedback'],
      description:'只修订 ' + gap.id + ' 及依赖它的项，保留其他产物。原因 ' + (gap.reason ?? '生成失败').slice(0,320),
      input:'追加已核实的失败原因、需要保留的输入输出以及可验证的修正要求。'})
  }
  const unassigned = auto ? unassignedNeeds(auto.routingPlan) : []
  const conflicts = auto?.routingPlan.planningIssues?.length ?? 0
  const needsSource = unassigned.length > conflicts || gaps.some(o => o.outcome === 'skip' || o.outcome === 'blocked')
  if (needsSource) {
    nextActions.push({action:'draft-with-sources',
      args:['create','draft',...(draft.paper?.deriveFromMaterials ? [] : [draft.query]),'--type','auto',
        ...(draft.paper?.offline ? ['--offline'] : []),'--from'],
      description:'有新依据时，带原始材料和补充材料重新规划。核对工具入口、版本和输入输出，保留原需求。',
      input:'追加原材料路径，再为每份补充材料追加 --from 和路径。不要提供凭据或患者数据。'})
  }
  const skipped = new Set(auto?.routingPlan.items.filter(item => item.decision === 'skip').flatMap(item => item.functionIds))
  const assessed = auto?.routingPlan.typeAssessments?.filter(row => skipped.has(row.functionId) || !hasAssessedChoice(row)) ?? []
  const withChoice = assessed.filter(hasAssessedChoice).length
  const skipHint = (conflicts ? '有 ' + conflicts + ' 项功能存在规划冲突，核对 planningIssues 后用 create revise --feedback 重新规划。' : '') +
    (withChoice ? '有 ' + withChoice + ' 项功能有选项但被跳过，先核对候选不能满足的必要条件。' : '') +
    (assessed.length > withChoice ? '有 ' + (assessed.length - withChoice) + ' 项功能无可选入口，先核对已有输入和必需操作。' : '')
  const details = [...gaps.map(g=>({id:g.id,reason:g.reason??g.outcome})), ...unassigned]
  const gapSummary = details.length ? (gaps.length ? '未交付 ' + gaps.length + ' 个目标。' : '') +
    details.slice(0,3).map(g=>g.id+'（'+g.reason.slice(0,200)+'）').join('，') + '。' +
    skipHint + (needsSource ? '缺执行入口或依据时，核对原文与可调用的工具。获得新材料后用 create draft --from 重新规划。'
      : gaps.length ? '根据失败原因使用 create revise --target 单独修订。' : '') +
    (allAvailable ? '现有组件已通过验收，无需重复安装。' : !completed && totalCount ? '可先验收已生成的组件。' : '') : undefined
  if (!ready) nextActions.push({action: 'revise', args: ['create', 'revise', '--draft', draft.draftId, '--feedback'], input: '在 args 末尾追加具体修改意见字符串。', description: '继承冻结材料和角色，保留原稿并生成子草稿。'})
  for (const id of progress.usableEntryIds) nextActions.push(inspectFormalEntryAction(id))
  return {...(build ? {entryIds:build.entryIds, jointCheck:jointCheckView(build.jointCheck)} : {}), ...progress, endpoint, completed, ready, ...(blockedReason ? {blockedReason} : {}), inventoryRoot: defaultUserInventoryRoot(), nextActions, ...(mechanisms ? {mechanisms, generation} : {}), ...(auto ? {routingPlan: auto.routingPlan, outcomes: auto.outcomes, generation,
      admissions: local && 'targets' in local ? local.targets : []} : {}), materialFiles: draft.materialFiles ?? [], resumeCommand: 'sagemed-cli create draft --draft ' + draft.draftId, draft,
    review: {revision: draft.revision, digest, phase: 'add' as const, guidance: entryAddReviewGuidance, entries: draft.status === 'produced' ? (draft.receipt as {entries?: unknown[]})?.entries ?? [] : []},
    next: waiting.length ? resourceHint(waiting)
      : revisions.length ? revisions[0]!.id + ' 需要修订。' + revisions[0]!.reason + '。请修订绑定、制品或组合，重新审阅后验收。'
      : retryJoint ? retryHint
      : !ready && gapSummary && (!blockedReason || !local && !draft.error) ? gapSummary
      : blockedReason ? blockedReason + '。补齐条件后重试，需修改内容时用 create revise 生成子稿。'
      : local && pending.length ? (pending[0]!.reason || '待通过准入检查') + '。' + retryHint
      : generation && generation.generated < generation.planned && completed ? '存在未交付的角色。查看 mechanisms，使用 create revise --role 补充证据或重试生成。'
      : ready ? '本次准入通过。读取当前 Formal Entry 后可接入 Harness，任务效果需另行验证。' : completed ? 'Entry 已登记，但准入尚未通过。检查 installationChecks/verificationError，修复后重试检查或生成新稿。' : draft.status === 'produced' ? '审阅实际 Entry 后使用 --accept 确认当前摘要，或 --feedback 提出修改。登记失败时先排除原因，复用原稿重试。' : '查看研究记录、错误与缺项，补充 --from 材料或使用 --feedback 提出具体改进并生成新稿。'}
}
/** Record acceptance separately. It never changes the reviewed inputs or acceptance digest. */
export async function recordBuildResult(draft: EntryAddDraft, build: NonNullable<EntryAddDraft['lastBuild']>) {
  const directory = join(defaultEntryAddDirectory(), draftId(draft.draftId))
  return withIntakeFileLock(join(directory, '.draft.lock'), async () => {
    draft.lastBuild = build
    await saveDraft(directory, draft)
    return entryAddDraftView(draft)
  })
}

export type EntryAddDraftView = ReturnType<typeof entryAddDraftView>
/** 数据：父草稿及具体改进意见；算法：冻结父版本，累积反馈并继承材料，在原生成链路中新建子草稿；支持 --role 单维修订。 */
export async function reviseEntryAddDraft(id: string, feedback: string, reviseRole?: string, target?: string, originalFeedback?: readonly string[]): Promise<EntryAddDraftView> {
  const reason = text(feedback, 'feedback'), parent = await loadEntryAddDraft(id)
  // A repair carries the user's original constraints and only the latest diagnosis.
  // Older hypotheses remain available on their own drafts, never as cumulative requirements.
  const inherited = originalFeedback ?? parent.feedback
  const options = new Map([['--parent-draft', parent.draftId], ['--feedback', [...inherited, reason].join('\n').slice(-19000)]])
  if (parent.paper?.targetType === 'auto') {
    assert(!target || !reviseRole, 'choose --target or --role')
    const {reviseTarget: _last, ...paper} = parent.paper
    const selector = target ?? reviseRole
    const receipt = autoReceipt(parent)
    assert(!selector || receipt, 'no existing plan to revise')
    const item = selector && receipt ? resolveTarget(receipt.routingPlan.items, selector) : undefined
    assert(!reviseRole || item?.role === reviseRole, 'not a plugin role')
    options.set('--paper-input', JSON.stringify({...paper, ...(item ? {reviseTarget: item.id} : {})}))
    return entryAddQueryCommand([parent.query], options, false)
  }
  if (target) {
    assert(!reviseRole && parent.paper?.mode === 'mechanisms', '--target requires a routed or multi-role draft')
    reviseRole = target
  }
  if (parent.paper?.reviseRole && !reviseRole) {
    const {reviseRole: _previous, ...paper} = parent.paper
    options.set('--paper-input', JSON.stringify(paper))
  }
  if (reviseRole !== undefined) {
    assert(parent.paper?.mode === 'mechanisms', '--role revise only applies to multi-mechanism paper drafts')
    assert(['orchestration', 'contextMemory', 'permissions', 'evaluationFeedback'].includes(reviseRole), 'invalid --role for revise: ' + reviseRole)
    options.set('--paper-input', JSON.stringify({...parent.paper, reviseRole}))
  }
  return entryAddQueryCommand([parent.query], options, false)
}
/** 数据：add 的 query、草稿、多轮反馈及确认；算法：本地研究与审阅先落盘，确认当前摘要后才写入用户库存并执行准入。 */
export async function entryAddDraftCommand(queries: string[], options: Map<string, string>, apply: boolean, root = defaultEntryAddDirectory(), researcher?: (draft: EntryAddDraft) => Promise<unknown>, admissionChecks?: Buffer | Map<string, Buffer>, rounds = 0) {
  assert(options.has('--draft') ? !queries.length : queries.length === 1, 'provide one quoted query or --draft ID')
  assert(apply ? options.has('--draft') && options.has('--confirm') && !['--feedback', '--research', '--input'].some(key => options.has(key)) : !options.has('--confirm'), 'confirmation requires --draft ID --confirm DIGEST --apply without edits')
  const id = options.has('--draft') ? draftId(options.get('--draft')!) : 'a-' + randomUUID().replaceAll('-', '').slice(0, 20)
  const parent = options.has('--parent-draft') ? await loadEntryAddDraft(options.get('--parent-draft')!, root) : undefined
  assert(!parent || !options.has('--draft') && parent.query === queries[0]?.trim(), 'retry must keep its parent query')
  const directory = join(resolve(root), id); await assertIntakePath(directory)
  if (options.has('--draft')) await loadEntryAddDraft(id, root)
  else {text(queries[0], 'query', 1200); await mkdir(directory, {recursive: true})}
  return withIntakeFileLock(join(directory, '.draft.lock'), async () => {
    const draft: EntryAddDraft = options.has('--draft') ? await loadEntryAddDraft(id, root) : {_locked: false, schemaVersion: 1, kind: 'dsh-med-entry-add-draft', draftId: id, revision: 1, query: queries[0]!.trim(), feedback: [], summary: '', sources: [], input: null, missing: ['需要调研真实论文或开源仓库，并整理冻结材料'], status: 'research-needed', research: [], materialPins: [], updatedAt: '', digest: '', ...(parent ? {parentDraftId:parent.draftId} : {})}
    if (!options.has('--draft')) {
      const paper = options.has('--paper-input') ? parsePaperInput(JSON.parse(options.get('--paper-input')!)) : parent?.paper
      if (paper) draft.paper = structuredClone(paper)
    }
    if (apply) {
      const confirmation = options.get('--confirm')!
      assert(draft.status === 'produced', 'draft has not produced Entries yet; review missing materials before building')
      assert(confirmation === entryAddAcceptanceDigest(draft), 'review the actual produced Entries and confirm their current digest before adding')
      const previousChecks = draft.localInventory && 'installationChecks' in draft.localInventory ? draft.localInventory.installationChecks : undefined
      const auto = autoReceipt(draft)
      const reuse = (draft.receipt as {reuseEntryIds?: string[]})?.reuseEntryIds?.length
      if (auto || reuse || admissionChecks || draft.localInventory?.status !== 'added' ||
          !previousChecks?.length || previousChecks.some(row => row.check.status !== 'passed')) {
        if (!auto) await (await import('./entry-compose.js')).assertAutomaticCompositionCurrent(draft.query, draft.receipt)
        for (const file of draft.materialFiles ?? []) assert(sha((await readIntakeFile(file.path, false, 8 * 1024 * 1024))!) === file.sha256, 'material preview changed; review the frozen draft before adding')
        assert(draft._locked === false, 'add draft is LOCKED; cannot retry registration')
        delete draft.lastBuild
        draft.additionApprovedDigest = confirmation
        draft.localInventory = auto ? await registerAuto(draft, auto, admissionChecks, rounds, options.has('--defer-unchecked'))
          : await registerProducedEntries(draft.receipt, draft.input, 'paper', admissionChecks, rounds, draft.paper?.offline)
        await saveDraft(directory, draft)
      }
      return entryAddDraftView(draft)
    }
    const mutate = !!researcher && draft.status === 'research-needed' || !options.has('--draft') || ['--feedback', '--research', '--input'].some(key => options.has(key))
    if (!mutate) return entryAddDraftView(draft)
    assert(draft._locked === false && draft.status !== 'produced', 'draft is locked or already produced; start a new query or use create revise')
    if (options.has('--draft')) draft.revision++
    if (options.has('--feedback')) {assert(draft.feedback.length < 100, 'too many draft rounds'); draft.feedback.push(text(options.get('--feedback'), 'feedback')); draft.input = null; draft.materialPins = []; delete draft.materialFiles; draft.status = 'research-needed'; draft.missing = ['新反馈需要重新整理并审阅材料']}
    await saveDraft(directory, draft)
    if (options.has('--research') || researcher) {
      try {
        const artifact = join(directory, 'research-' + randomUUID() + '.json')
        const raw: unknown = options.has('--research') ? JSON.parse((await readIntakeFile(resolve(options.get('--research')!), false, 16 * 1024 * 1024))!.toString('utf8')) : await researcher!(draft)
        await applyResearch(draft, raw)
        await writeFile(artifact, JSON.stringify({_locked: false, kind: 'caller-research-report', report: raw}, null, 2) + '\n', {flag: 'wx'})
        draft.research.push({kind: 'caller-report', artifact, sha256: sha((await readIntakeFile(artifact))!)})
        const report = object(raw, 'research report')
        if (researcher && !options.has('--research') && report.route === 'auto' && draft.paper?.targetType === 'auto') {
          draft.receipt = report.receipt
          const receipt = autoReceipt(draft)!
          if (receipt.outcomes.some(o => o.entryId) && !draft.missing.length) {
            draft.approvedDigest = entryAddReviewDigest(draft)
            draft.status = 'produced'
          }
        } else if (researcher && !options.has('--research') && report.receipt && !draft.missing.length) {
          const receipt = object(report.receipt, 'generated Entry receipt')
          const allowed = draft.paper ? ['skill', 'mcp', 'cli', 'dsh-plugin'] : ['skill', 'mcp']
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
      assert(draft.sources.length && draft.research.length, 'provide research references before preparing materials')
      await applyResearch(draft, {summary: draft.summary, sources: draft.sources, missing: draft.missing, input: JSON.parse((await readIntakeFile(resolve(options.get('--input')!), false, 8 * 1024 * 1024))!.toString('utf8'))})
    }
    if (draft.input) await saveMaterialFiles(draft, directory)
    await saveDraft(directory, draft); new my_logger('entry_add').info('draft', {draftId: id, revision: draft.revision, status: draft.status}); return entryAddDraftView(draft)
  }).catch(async error => {
    let saved = false
    try {saved = !!await readIntakeFile(join(directory, 'draft.json'), true, 32 * 1024 * 1024)} catch { /* 保留原错误，不把不存在的草稿称作可续接。 */ }
    if (saved) throw new EntryAddDraftOperationError(id, error)
    throw error
  })
}

/** 数据：query 或续接参数；算法：统一走本地目录去重与本地配置模型公开文献/仓库研究，仅明确提交才登记。 */
export async function entryAddQueryCommand(queries: string[], options: Map<string, string>, apply: boolean, admissionChecks?: Buffer | Map<string, Buffer>, rounds = 0): Promise<EntryAddDraftView> {
  if (!queries.length && (options.has('--paper') || options.has('--paper-input')) && !options.has('--draft')) queries = [defaultPaperQuery]
  const effective = new Map(options)
  const saved = options.has('--draft') ? await loadEntryAddDraft(options.get('--draft')!) : undefined
  const submitted = saved?.status === 'produced'
  // Reopening a completed automatic draft is read-only. Only build accepts or rechecks a plan.
  if (!apply && saved?.paper?.targetType === 'auto' && submitted && !options.has('--feedback')) return entryAddDraftView(saved)
  const parent = options.has('--parent-draft') ? await loadEntryAddDraft(options.get('--parent-draft')!) : undefined
  if (options.has('--paper') || options.has('--paper-input') || saved?.paper || parent?.paper) {
    if (options.has('--paper')) effective.set('--paper-input', JSON.stringify(await capturePaperInput(options)))
    if (apply) return entryAddDraftCommand(queries, effective, true, undefined, undefined, admissionChecks, rounds)
    if (saved?.status === 'produced' && saved.additionApprovedDigest && saved.localInventory?.status === 'added' && !options.has('--feedback')) return entryAddDraftCommand([], new Map([['--draft', saved.draftId], ['--confirm', entryAddAcceptanceDigest(saved)]]), true)
    return entryAddDraftCommand(queries, effective, false, undefined, submitted ? undefined : researchPaperEntry)
  }
  if (apply) return entryAddDraftCommand(queries, effective, true, undefined, undefined, admissionChecks, rounds)
  if (saved?.status === 'produced' && saved.additionApprovedDigest && saved.localInventory?.status === 'added' && !options.has('--feedback')) {
    return entryAddDraftCommand([], new Map([['--draft', saved.draftId], ['--confirm', entryAddAcceptanceDigest(saved)]]), true)
  }
  const needsResearch = !saved || saved.status === 'research-needed' || options.has('--feedback')
  const researcher = !submitted && needsResearch && !options.has('--research') && !options.has('--input') ? async (draft: EntryAddDraft) => {
    const check = await (await import('./entry-add-existing.js')).checkExistingEntries(draft.query)
    if (check.covered) {
      await check.assertCurrent()
      return (await import('./entry-compose.js')).automaticCompositionReport(draft.query, {entryIds: [check.covered.id], summary: '复用匹配的正式组件 ' + check.covered.name, actions: ['使用现有正式组件 ' + check.covered.id]})
    }
    if (options.has('--offline') || process.env.DSH_MED_OFFLINE === '1') {
      return {summary: '离线模式未找到匹配的现有 Formal 组件；请提供 --from <FILE> 或去掉 --offline 以检索公开文献与仓库。', sources: [], missing: ['离线目录无完全匹配组件，需提供本地文档或允许联网调研']}
    }
    const {localFallbackResearch} = await import('./paper2plugin/literature.js')
    const fb = await localFallbackResearch(draft.query, check.existingEntries)
    if (fb.materials.length) {
      draft.paper = options.get('--type') === 'auto' ? {materials: fb.materials, targetType: 'auto'} : {materials: fb.materials, mode: 'mechanisms'}
      return await researchPaperEntry(draft)
    }
    return {summary: fb.summary, sources: fb.sources.filter(s => s.kind !== 'paper' || s.url.startsWith('https://')), missing: ['未检索到可提取全文的开放论文或参考仓库；可用 --from <FILE|PMCID|URL> 指定具体材料']}
  } : undefined
  return entryAddDraftCommand(queries, effective, false, undefined, researcher)
}
