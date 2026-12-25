// LOCKED: false
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {loadCliEntryIndex} from '../../core/catalog/cli-inventory.js'
import {entryInstallRequest} from '../../core/catalog/entry-index.js'
import {loadSearchSnapshot, prepareSearch} from '../search/search-cli.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {loadOptionalSettings} from './settings.js'
import {assertJson, defaultMechanisms, defaultRequiredOutputs, identifier, MAX_HARNESS_ENTRIES, mechanismNames, object, parseHarnessReview, parseManifest, selectedHarnessEntries, text, type HarnessEntry, type HarnessManifest, type HarnessReview} from './manifest.js'
import {createStoredHarness, loadStoredHarness, parseHarnessEdit, reviseStoredHarness} from './store.js'

/** 数据：Entry ID 集合与机制补丁；算法：复用 Formal 准入及来源固定，一次提交完整 Harness 修订。 */
export async function attachHarnessEntries(id: string, ids: string[], options: {reason: string; expectedRevision: number; root?: string; removeEntries?: string[]}, patch: unknown = {}) {
  const update = parseHarnessEdit(patch), h = await loadStoredHarness(id, options.root, options.expectedRevision)
  const selected = await resolveHarnessEntries(ids), removed = options.removeEntries ?? []
  assert(new Set(removed).size === removed.length && removed.every(id => !ids.includes(id) && selectedHarnessEntries(h).some(e => e.entryId === id)), 'invalid removed Entry selection')
  const keep = selectedHarnessEntries(h).filter(e => !ids.includes(e.entryId) && !removed.includes(e.entryId))
  const placement = placeEntries([...keep, ...selected.entries], h.mechanisms)
  const mechanismEdits = update.mechanisms as Record<string, object> | undefined
  const mechanisms = Object.fromEntries(mechanismNames.map(role => {
    const m = placement.mechanisms[role]
    return [role, {...(m.entries ? {entries: m.entries} : {}), ...(m.entryConfig ? {entryConfig: m.entryConfig} : {}), ...mechanismEdits?.[role]}]
  }))
  return reviseStoredHarness(id, {...update, environment: placement.environment, mechanisms}, options)
}
/** 数据：已固定的选集与机制配置；算法：依据组件声明分配槽位，移除失效的逐组件参数。 */
function placeEntries(entries: HarnessEntry[], mechanisms = defaultMechanisms()) {
  const next = structuredClone(mechanisms)
  for (const role of mechanismNames) {
    const selected = entries.filter(e => e.harness?.role === role)
    if (selected.length || next[role].entries) next[role].entries = selected
    if (next[role].entryConfig) next[role].entryConfig = Object.fromEntries(Object.entries(next[role].entryConfig!).filter(([id]) => selected.some(e => e.entryId === id)))
  }
  return {environment: {entries: entries.filter(e => !e.harness || e.harness.role === 'environment')}, mechanisms: next}
}

/** 数据：Agent 明确选择的 Entry；算法：重查可搜索 Formal 状态和可安装来源，绑定当前内容摘要。 */
export async function resolveHarnessEntries(ids: string[]): Promise<{entries: HarnessEntry[]; snapshot?: string; mcpNames: Map<string,string>}> {
  assert(ids.length <= MAX_HARNESS_ENTRIES && new Set(ids).size === ids.length, 'invalid Entry selection')
  if (!ids.length) return {entries:[], mcpNames:new Map()}
  const snapshot = await loadSearchSnapshot()
  const index = await loadCliEntryIndex()
  const mcpNames = new Map<string,string>()
  const entries = ids.map(id => {
    const visible = snapshot.entries.find(e => e.id === id), entry = index.entries.find(e => e.id === id)
    assert(visible?.searchable && visible.trust === 'formal' && entry, 'Entry is not searchable Formal: ' + id)
    if (entry.type === 'mcp') mcpNames.set(id, entry.sourceName ?? entry.name)
    const source = {...entry.source, revision: /^[a-f0-9]{64}$/.test(entry.source.revision) ? 'sha256:' + entry.source.revision : entry.source.revision}
    return {type: entry.type, ...(entry.harness ? {harness: entry.harness} : {}), entryId: id, source, entryDigest: snapshotDigest(entry), install: entryInstallRequest(entry)}
  })
  await snapshot.assertCurrent()
  return {entries, snapshot: snapshot.snapshotId, mcpNames}
}
/** 数据：查询词；算法：复用原 Inventory 的检索与资格过滤。 */
export async function searchHarnessEntries(query: string) {return prepareSearch(await loadSearchSnapshot(), text(query, 'query', 1200), {}, 20).response}
/** The parent supplies intent and identifiers. Source pins and registrations are resolved locally. */
export function parseGenerationPlan(value: unknown) {
  assertJson(value)
  const plan = object(value, ['instructions', 'entries', 'review'])
  assert(Array.isArray(plan.entries) && plan.entries.length <= MAX_HARNESS_ENTRIES, `plan.entries must be an array of up to ${MAX_HARNESS_ENTRIES} formal IDs`)
  const entries = plan.entries.map(id => text(id, 'entry ID', 1200))
  assert(new Set(entries).size === entries.length, 'duplicate plan entry')
  const review = parseHarnessReview(plan.review)
  for (const rule of review.componentUse ?? []) assert(entries.includes(rule.entryId), 'componentUse requires a selected Entry: ' + rule.entryId)
  return {instructions: text(plan.instructions, 'instructions'), entries, review}
}

/** 数据：已配置的 metaharness 设置（若存在）；算法：读取已绑定运行时中 @deepseek-ai/dsh 的实际版本，未配置时回退至默认基线版本。 */
async function resolveCompatibilityDshVersion(root?: string): Promise<string> {
  const settings = await loadOptionalSettings(root).catch(() => undefined)
  if (!settings?.runtime) return '0.3.0-rc.4'
  try {
    const pkg = JSON.parse(await readFile(join(settings.runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')) as {version?: unknown}
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version
  } catch {
    // 未安装或不可读时保留默认基线版本。
  }
  return '0.3.0-rc.4'
}

/** 数据：任务、明确选集和缺口；算法：生成可审阅声明，默认机制可编辑，不自动推断能力已覆盖。 */
export async function generateHarness(options: {id: string; query: string; instructions?: string; entries?: string[]; review?: HarnessReview; gaps?: string[]; baseProfile?: string; preset?: string; root?: string}) {
  const id = identifier(options.id), query = text(options.query, 'query', 1200)
  const preset = options.preset === undefined ? null : identifier(options.preset)
  const selected = await resolveHarnessEntries(options.entries ?? [])
  const dshVersion = await resolveCompatibilityDshVersion(options.root)
  const gaps = options.gaps ?? [], now = new Date().toISOString()
  const h: HarnessManifest = parseManifest({schemaVersion: 1, kind: 'dsh-med-metaharness', id, revision: 1, status: 'draft',
    compatibility: {dshVersion, ...(selected.snapshot ? {inventorySnapshot:selected.snapshot} : {})},
    task: {query, instructions: options.instructions ?? query}, ...placeEntries(selected.entries),
    dsh: {baseProfile: options.baseProfile ?? 'sdk', bundle: {name: '@local/' + id.replaceAll('_', '-'), version: '1.0.0'}, preset},
    launch: {mode: preset === null ? 'subprocess' : 'in-process', profile: 'med-' + id, providerName: 'med-' + id, toolName: 'med_' + id.replaceAll('-', '_'), deployment: null},
    outputs: {required: [...defaultRequiredOutputs], evidenceFields: ['source', 'method', 'limitations']},
    pending: [...(selected.entries.length || options.review ? [] : ['尚未选择专用能力，由宿主 Agent 评估是否需要补充']), ...gaps],
    review: options.review ?? null,
    provenance: {createdAt: now, updatedAt: now, reason: '根据任务生成，由宿主 Agent 选择能力与机制', selection: 'agent', gaps},
  })
  const saved = await createStoredHarness(h, options.root)
  new my_logger('metaharness').info('generated', {id, revision: h.revision, entries: selected.entries.length})
  return saved
}
