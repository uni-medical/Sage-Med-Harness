// LOCKED: false
import {withoutNativePluginRegistry} from './dsh-native-entries.js'
import {withoutGeneratedComponents} from '../graph/generated-components-graph.js'
import {withoutRuntimeControls} from '../graph/runtime-controls-graph.js'
import {parseEntryHarness, type EntryHarness} from '../../commands/create/entry-harness.js'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {existsSync, readdirSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {Worker} from 'node:worker_threads'
import {assertIntakePath, readIntakeFile, withIntakeFileLock, entryWriterWaitMs} from '../shared/fs-lock.js'
import {PACKAGE_ROOT} from '../shared/paths.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {capabilityIdentity, parseCapabilityRegistry, type CapabilityRegistry, type CapabilityRecord, type CapabilityRelation} from '../graph/capability-registry.js'
import {readRequiredResources} from './required-resources.js'
import {parseCatalogUnitEntry, type CatalogUnitEntry} from './entry-index.js'
import {my_logger} from '../shared/my-logger.js'
import {pythonArtifact, pythonSource} from '../../commands/create/generated-python-install.js'
import {generatedSkillArtifact, generatedSkillSource} from '../../commands/create/generated-skill-install.js'
import {generatedPluginArtifact, generatedPluginSource} from '../../commands/create/generated-plugin-install.js'
import {generatedMcpArtifact, generatedMcpSource} from '../../commands/create/generated-mcp-install.js'
import {materializeUserPlugin} from '../../commands/create/user-plugin-files.js'
import {readInventoryStores, writeInventoryStores, isFormalAdmission} from './formal-inventory.js'
import {paperMechanismAdmission, paperMechanismCapability} from '../graph/paper-plugin-graph/registry.js'

export interface UserInstallationCheck {
  schemaVersion: 1; entryVersion: string; status: 'passed' | 'configure' | 'failed'
  admissionVersion?: 2
  checkedAt: string; source: string | null; reason: string
  report: string; reportSha256: string
  installationId: string | null; installedPath: string | null
}

export interface UserRelation {
  type: 'uses' | 'requires'; to: string; condition: string | null
  target: {source: {repository: string; revision: string}; componentId: string}
  evidence: {source: string; content: string; quote: string}
}
export interface UserEntry {
  id: string; stableId: string; version: string
  entry: CatalogUnitEntry; capabilities: Array<Omit<CapabilityRecord, 'id' | 'implementationId' | 'contractDigest'>>
  relations: UserRelation[]; materials: Array<{source: string; content: string; encoding?: 'base64'}>
  raw: Record<string, unknown>; origin: 'file' | 'production-api' | 'paper'
  installationCheck?: UserInstallationCheck
}
export interface UserInventory {
  _locked: boolean; schemaVersion: 1; kind: 'dsh-med-user-inventory'; entries: UserEntry[]; digest: string
}
/** Explicit read scope for embedded callers; undefined preserves the CLI environment default. */
export interface UserInventoryReadOptions { formalRoot?: string }
/** Package-internal location used up to 0.2.1. Package upgrades replace it, so it is only checked for leftovers. */
export const legacyUserInventoryRoot = (): string => resolve(PACKAGE_ROOT, 'data/user-inventory')
let legacyNoticeShown = false
/** Warn once when the old package-internal directory still holds user data that the new default no longer reads. */
function noticeLegacyUserInventory(root: string): void {
  if (legacyNoticeShown || process.env.DSH_MED_USER_INVENTORY) return
  legacyNoticeShown = true
  const legacy = legacyUserInventoryRoot()
  let names: string[] = []
  try {names = readdirSync(legacy).filter(name => name !== 'README.md')} catch {return}
  if (!names.length || existsSync(join(root, 'index.json'))) return
  process.stderr.write(`sagemed-cli: user components and drafts are now stored in ${root}. Found older data in ${legacy}; move it there, or set DSH_MED_USER_INVENTORY=${legacy} to keep using it.\n`)
}
/** 数据：可选部署路径；算法：默认保存在用户目录 ~/.dsh-med/user-inventory，升级 CLI 不会删除，且不随 cwd 改变。 */
export const defaultUserInventoryRoot = (): string => {
  const root = resolve(process.env.DSH_MED_USER_INVENTORY ?? join(homedir(), '.dsh-med', 'user-inventory'))
  noticeLegacyUserInventory(root)
  return root
}
/** 数据：集合目录；算法：所有读写入口共享一个索引路径。 */
export const userInventoryPath = (root = defaultUserInventoryRoot()): string => join(root, 'index.json')
/** 数据：未知 JSON；算法：限制为普通对象，拒绝空值及数组。 */
function object(raw: unknown, label: string): Record<string, unknown> {assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid ' + label); return raw as Record<string, unknown>}
/** 数据：外部文本；算法：限制长度并保留实际正文，不推断缺失事实。 */
function text(raw: unknown, label: string, max = 16000): string {assert(typeof raw === 'string' && raw.trim() && raw.length <= max && !raw.includes('\0'), 'invalid ' + label); return raw}
/** 数据：集合正文；算法：摘要不包含锁定状态，锁定不会损坏已有身份。 */
function inventoryDigest(entries: UserEntry[]): string {return snapshotDigest({schemaVersion: 1, kind: 'dsh-med-user-inventory', entries})}
/** 数据：已验证集合与检索范围；算法：只投影该范围，摘要仍绑定每条内容、准入与证据。 */
export function userInventoryView(inventory: UserInventory, scope: 'formal' | 'all' = 'all'): UserInventory {
  if (scope === 'all') return inventory
  const entries = inventory.entries.filter(row => row.entry.trust === 'formal')
  return {...inventory, entries, digest: inventoryDigest(entries)}
}
/** 数据：单条来源内容；算法：生成稳定、带命名空间的 CLI ID，不覆盖原生 ID。 */
export function userEntryId(type: string, stableId: string): string {return type + ':user/added/' + snapshotDigest(stableId).slice(0, 24)}
/** 数据：原记录的版本正文；算法：绑定实际输入和声明，新增来源不改变同一记录的内容版本。 */
function entryVersion(row: Omit<UserEntry, 'id' | 'version' | 'entry'>): string {return snapshotDigest({stableId: row.stableId, raw: row.raw, capabilities: row.capabilities, relations: row.relations, materials: row.materials})}
/** 数据：外部材料数组；算法：仅归档实际内联材料，不读取 API 服务端路径或执行材料。 */
function materials(raw: unknown): UserEntry['materials'] {
  const rows: UserEntry['materials'] = []
  const visit = (value: unknown, depth = 0): void => {
    assert(depth < 20, 'user materials nesting exceeds 20')
    if (Array.isArray(value)) {for (const item of value) visit(item, depth + 1); return}
    if (!value || typeof value !== 'object') return
    const row = value as Record<string, unknown>
    if ((typeof row.filename === 'string' || typeof row.source === 'string') && typeof row.content === 'string') {
      assert(row.encoding === undefined || row.encoding === 'base64', 'unsupported material encoding')
      const content = text(row.content, 'material content', 8 * 1024 * 1024)
      if (row.encoding) assert(Buffer.from(content, 'base64').toString('base64') === content, 'invalid canonical base64 material')
      rows.push({source: text(row.filename ?? row.source, 'material source', 1000), content, ...(row.encoding ? {encoding: row.encoding} : {})})
    }
  }
  visit(raw); assert(rows.length <= 200 && Buffer.byteLength(JSON.stringify(rows)) <= 16 * 1024 * 1024, 'user materials exceed 16 MiB'); return rows
}
/** 数据：能力声明；算法：保留提供的标签；无结构能力时只把用途作为未分类声明，不补造输入输出。 */
function capabilities(raw: unknown, description: string): UserEntry['capabilities'] {
  if (raw === undefined || Array.isArray(raw) && !raw.length) return [{domain: 'unclassified', subdomain: 'unclassified', task: description, inputs: [], outputs: [], database: []}]
  assert(Array.isArray(raw) && raw.length <= 100, 'invalid user capabilities')
  return raw.map(value => {
    const row = object(value, 'user capability')
    const io = (input: unknown): CapabilityRecord['inputs'] => {
      assert(Array.isArray(input), 'user capability IO must be arrays')
      return input.map(value => {const field = object(value, 'semantic IO'); return {type: text(field.type, 'semantic type', 1000), ...(field.format === undefined ? {} : {format: text(field.format, 'semantic format', 1000)})}})
    }
    const database = row.database ?? row.dataSources ?? []; assert(Array.isArray(database) && database.every(value => typeof value === 'string'), 'invalid user data sources')
    return {domain: text(row.domain ?? 'unclassified', 'domain', 1000), subdomain: text(row.subdomain ?? 'unclassified', 'subdomain', 1000), task: text(row.task, 'task'), inputs: io(row.inputs ?? []), outputs: io(row.outputs ?? []), database}
  })
}
/** 数据：新增声明及当前可见身份；算法：只允许新增 Entry 自己声明出边，并固定目标版本和实际引文。 */
function relations(raw: unknown, registry: CapabilityRegistry | undefined): UserRelation[] {
  if (raw === undefined) return []
  assert(Array.isArray(raw) && raw.length <= 100, 'invalid user relations')
  return raw.map(value => {
    const row = object(value, 'user relation'), evidence = object(row.evidence, 'user relation evidence')
    assert(['uses', 'requires'].includes(String(row.type)), 'user relations support uses/requires')
    const target = registry?.implementations.find(entry => entry.id === row.to); assert(target, 'user relation requires an exact current target Entry ID')
    const content = text(evidence.content, 'relation source content', 1024 * 1024), quote = text(evidence.quote, 'relation quote')
    assert(content.includes(quote), 'user relation quote is absent from material')
    const condition = row.condition === undefined || row.condition === null ? null : text(row.condition, 'relation condition', 2000)
    assert(row.type !== 'requires' || condition, 'requires needs an explicit task condition')
    return {type: row.type as UserRelation['type'], to: target.id, condition, target: {source: target.source, componentId: target.componentId}, evidence: {source: text(evidence.source, 'relation source', 4000), content, quote}}
  })
}
/** 数据：用户文件或生产 API 记录；算法：保留原文，以独立命名空间生成 Candidate，只有真实固定来源允许携带安装定义。 */
export function normalizeUserEntry(raw: unknown, origin: UserEntry['origin'], registry?: CapabilityRegistry, input?: unknown): UserEntry {
  const wrapper = object(raw, 'user Entry'), source = object(wrapper.entry ?? wrapper, 'user Entry body')
  readRequiredResources(source.requiredResources)
  const type = source.type === 'mcp-tool' ? 'mcp' : String(source.type); assert(['mcp', 'cli', 'skill', 'dsh-plugin'].includes(type), 'invalid user Entry type')
  const stableId = text(source.stable_id ?? source.id, 'stable Entry ID', 1200), id = userEntryId(type, stableId)
  const existing = registry?.implementations.find(entry => entry.id === id)
  assert(!existing || existing.userEntry, 'user Entry ID collides with the native inventory')
  const name = text(source.name, 'user Entry name', 500), description = text(source.description, 'user Entry description')
  const tags = source.tags ?? source.categories ?? []; assert(Array.isArray(tags) && tags.length <= 64 && tags.every(tag => typeof tag === 'string' && tag.length <= 200), 'invalid user Entry tags')
  const claims = capabilities(wrapper.capabilities ?? source.capabilities, description), outgoing = relations(wrapper.relations, registry)
  const captured = materials(wrapper.materials ?? input), body = {stableId, raw: source, capabilities: claims, relations: outgoing, materials: captured, origin}
  assert(type === 'skill' || captured.every(file => !file.encoding), 'binary materials are supported only in Skill bundles')
  const version = entryVersion(body), rawSource = object(source.source ?? {}, 'Entry source')
  const repository = typeof rawSource.repository === 'string' ? rawSource.repository.replace(/^https:\/\/github.com\//, '').replace(/\.git\/?$/, '').replace(/\/$/, '') : ''
  const pinned = /^[\w.-]+\/[\w.-]+$/.test(repository) && typeof rawSource.revision === 'string' && /^[a-f0-9]{40}$/.test(rawSource.revision)
  let catalog: CatalogUnitEntry | undefined
  if (source.component_id !== undefined) {
    catalog = parseCatalogUnitEntry({...source, trust: 'candidate', install: source.install ? {...object(source.install, 'install'), verification: 'unverified', requires_allow_unreviewed: true, verified_artifact: undefined} : undefined})
    assert(pinned, 'an installation binding requires a full immutable Git source')
  }
  const entry: CatalogUnitEntry = {schemaVersion: 1, ...(source.harness === undefined ? {} : {harness: parseEntryHarness(source.harness, type)}), id, type: type as CatalogUnitEntry['type'], provider: type + ':user/added', name, description,
    source: pinned ? {repository: 'https://github.com/' + repository, revision: rawSource.revision as string} : {repository: 'user-inventory:' + snapshotDigest(stableId).slice(0, 24), revision: version},
    evidence: [], categories: tags, trust: 'candidate', componentId: catalog?.componentId ?? 'user:' + snapshotDigest(stableId).slice(0, 24), sourceName: catalog?.sourceName ?? name,
    ...(catalog?.selection === undefined ? {} : {selection: catalog.selection}), ...(catalog?.install ? {install: catalog.install} : {}), ...(type === 'mcp' ? {mcpInventory: catalog?.mcpInventory ?? {mode: 'generic' as const, adapter: 'user-declaration', completeness: 'lower-bound' as const}} : {})}
  if (type==='cli' && stableId.startsWith('paper-python:')) {
    assert(pinned && !catalog,'Python adapter must use a pinned file and no catalog override')
    entry.selection=name
    pythonArtifact({id,version,entry,materials:captured})
  }
  return {id, version, entry, ...body}
}

/** 数据：内部实际检查记录；算法：固定内容版本和证据位置，通过才投影为 Formal，外部生产回执不能直接提供此状态。 */
function withInstallationCheck(row: UserEntry, check: UserInstallationCheck): UserEntry {
  assert(check && Object.keys(check).every(key => ['schemaVersion', 'admissionVersion', 'entryVersion', 'status', 'checkedAt', 'source', 'reason', 'report', 'reportSha256', 'installationId', 'installedPath'].includes(key)), 'unknown installation check field')
  assert(check.admissionVersion === undefined || check.admissionVersion === 2, 'unknown admission policy version')
  assert(check && check.schemaVersion === 1 && check.entryVersion === row.version && ['passed', 'configure', 'failed'].includes(check.status), 'invalid user installation check identity')
  assert(typeof check.checkedAt === 'string' && Number.isFinite(Date.parse(check.checkedAt)) && typeof check.reason === 'string', 'invalid installation check date/reason')
  assert(typeof check.report === 'string' && /^checks\/[a-f0-9]{24}\/[a-f0-9-]+\/result\.json$/.test(check.report) && check.report.split('/')[1] === row.id.split('/').at(-1) && /^[a-f0-9]{64}$/.test(check.reportSha256), 'invalid installation check evidence reference')
  const next = {...row, installationCheck: check, entry: structuredClone(row.entry)}
  if (check.status === 'passed') {
    assert(check.source && check.installationId && /^(?:skill|mcp|cli|dsh-plugin)-[a-f0-9]{24}$/.test(check.installationId) && check.installedPath, 'successful check requires a real installation receipt')
    if (check.source.startsWith('user-cli:')) {
      assert(row.stableId.startsWith('paper-python:') && check.source===pythonSource(pythonArtifact(row)),'Python adapter identity changed')
      next.entry.install={source:check.source, installability:'ready', verification:'source-reviewed',requiresAllowUnreviewed:true}
    } else if (check.source.startsWith('user-skill:')) {
      assert(check.source === generatedSkillSource(generatedSkillArtifact(row)), 'installation check differs from generated Skill materials')
      next.entry.install = {source: check.source, installability: 'ready', verification: 'source-reviewed', requiresAllowUnreviewed: true}
    } else if (check.source.startsWith('user-plugin:')) {
      assert(check.source === generatedPluginSource(generatedPluginArtifact(row)), 'installation check differs from generated Plugin materials')
      next.entry.install = {source: check.source, installability: 'ready', verification: 'source-reviewed', requiresAllowUnreviewed: true}
    } else if(check.source.startsWith('user-mcp:')) {
      assert(check.source===generatedMcpSource(generatedMcpArtifact(row)),'installation check differs from generated MCP materials')
      next.entry.install = {source: check.source, installability: 'ready', verification: 'source-reviewed', requiresAllowUnreviewed: true}
    } else assert(row.entry.install?.source === check.source, 'installation check differs from Entry install target')
    const refs = readRequiredResources(row.raw.requiredResources).filter(r => r.required).map(r => r.configRef)
    if (refs.length && next.entry.install) {
      next.entry.install.requiredEnvRefs = [...new Set([...next.entry.install.requiredEnvRefs ?? [], ...refs])]
    }
    next.entry.trust = 'formal'
  }
  return next
}
/** 数据：完整或分段的用户记录；算法：逐条重建来源、版本及派生字段，保留原安装观察校验。 */
export function verifyUserInventoryRows(entries: UserEntry[]): void {
  const seen = new Set<string>()
  for (const row of entries) {
    assert(row && ['file', 'production-api', 'paper'].includes(row.origin) && !seen.has(row.id) && row.id === userEntryId(row.entry.type, row.stableId) && row.entry.id === row.id, 'invalid user Entry content binding')
    // Rebuild the derived Entry with the original pinned source; target bindings are checked against current data when composed.
    const targetRegistry = {implementations: row.relations.map(relation => ({id: relation.to, ...relation.target}))} as CapabilityRegistry
    let rebuilt = normalizeUserEntry({entry: row.raw, capabilities: row.capabilities, relations: row.relations, materials: row.materials}, row.origin, targetRegistry)
    // 重建已重新计算完整来源摘要，直接核对该结果，避免重复散列相同全文。
    assert(row.version === rebuilt.version, 'invalid user Entry content binding')
    if (row.installationCheck) rebuilt = withInstallationCheck(rebuilt, row.installationCheck)
    // 重建结果仍逐字段核对，避免为相同全文材料再次序列化并计算两次摘要。
    assert(isDeepStrictEqual(rebuilt, row), 'user Entry projection binding changed without its source')
    seen.add(row.id)
  }
}
/** 数据：未知集合；算法：先检查锁定状态、格式与数量上限，供同步及并行读取共用。 */
function userInventoryHeader(raw: unknown): UserInventory {
  const value = object(raw, 'user inventory') as unknown as UserInventory
  assert(typeof value._locked === 'boolean' && value.schemaVersion === 1 && value.kind === 'dsh-med-user-inventory' && Array.isArray(value.entries) && value.entries.length <= 10000, 'invalid user inventory header')
  return value
}
/** 数据：磁盘用户集合；算法：校验所有版本、派生身份和总摘要，不能用手工改派生字段改变信任或安装。 */
export function parseUserInventory(raw: unknown): UserInventory {
  const value = userInventoryHeader(raw)
  verifyUserInventoryRows(value.entries)
  assert(value.digest === inventoryDigest(value.entries), 'user inventory digest mismatch'); return value
}
/** 数据：本次 JSON 读取的独占快照；算法：大集合最多分四路执行相同逐条校验，汇合后核对跨段身份与完整摘要，不缓存历史信任。 */
async function parseStoredUserInventory(raw: unknown): Promise<UserInventory> {
  const value = userInventoryHeader(raw)
  if (value.entries.length < 512) return parseUserInventory(value)
  const workerUrl = new URL(import.meta.url.endsWith('.ts') ? './user-inventory-worker.ts' : './user-inventory-worker.js', import.meta.url)
  // 默认沿用 Node 的参数继承；stdin/eval 调用只移除文件 Worker 不接受的输入格式参数。
  const execArgv = process.execArgv.some(arg => arg === '--input-type' || arg.startsWith('--input-type='))
    ? process.execArgv.filter((arg, index, args) => arg !== '--input-type' && !arg.startsWith('--input-type=') && args[index - 1] !== '--input-type') : undefined
  const pending = Array.from({length: 4}, (_, index) => new Promise<void>((resolveWorker, reject) => {
    const entries = value.entries.slice(Math.floor(value.entries.length * index / 4), Math.floor(value.entries.length * (index + 1) / 4))
    const worker = new Worker(workerUrl, {workerData: {entries}, ...(execArgv ? {execArgv} : {})})
    let accepted = false, failure: Error | undefined
    worker.on('message', message => {if (message === true) accepted = true; else failure = Error('invalid inventory validation worker response')})
    worker.on('error', error => {failure = error})
    worker.on('exit', code => {if (code === 0 && accepted && !failure) resolveWorker(); else reject(failure ?? Error('inventory validation worker failed: ' + code))})
  }))
  // 任一分段失败也等待本次所有线程退出，不能在后台仍有校验时释放写锁。
  const results = await Promise.allSettled(pending), failure = results.find(result => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
  assert(new Set(value.entries.map(row => row.id)).size === value.entries.length, 'invalid user Entry content binding')
  assert(value.digest === inventoryDigest(value.entries), 'user inventory digest mismatch')
  return value
}
/** 数据：用户目录；算法：完整核对两个索引、来源与磁盘证据，返回本次已验证的联合记录。 */
export async function loadUserInventoryContents(root = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}): Promise<Pick<UserInventory, '_locked' | 'entries'>> {
  const inventories: UserInventory[] = []
  for (const store of await readInventoryStores(root, options)) {
    const inventory = store.value ? await parseStoredUserInventory(store.value) : {_locked: false, schemaVersion: 1 as const, kind: 'dsh-med-user-inventory' as const, entries: [], digest: inventoryDigest([])}
    if (store.formal) assert(inventory.entries.every(isFormalAdmission), 'Formal inventory contains an Entry without full admission')
    inventories.push(inventory)
    const evidenceRoot = store.root
    for (const row of inventory.entries) if (row.installationCheck) {
      const check = row.installationCheck, reportBytes = await readIntakeFile(join(evidenceRoot, check.report), false, 16 * 1024 * 1024)
      assert(reportBytes && createHash('sha256').update(reportBytes).digest('hex') === check.reportSha256, 'user installation report changed')
      const report = JSON.parse(reportBytes.toString('utf8'))
      assert(report.kind === 'dsh-med-user-entry-install-check' && report.entryId === row.id && report.entryVersion === row.version && report.status === check.status && report.source === check.source, 'installation report identity changed')
      assert(report.admissionVersion === check.admissionVersion, 'installation admission policy changed')
      if (check.admissionVersion === 2 && check.status === 'passed') assert(report.independentCheck, 'Formal v2 requires independent and integration evidence')
      if (report.independentCheck) await (await import('../../commands/create/user-entry-independent-check.js')).verifyIndependentObservation(join(evidenceRoot, 'checks', row.id.split('/').at(-1)!), row.version, report.independentCheck, check.status === 'passed', check.admissionVersion === 2)
      if (check.status === 'passed') {
        assert(report.outcome?.status === 'installed' && report.outcome.installationId === check.installationId && report.outcome.installedPath === check.installedPath, 'installation report has no successful actual outcome')
        const stages = report.outcome.stages
        assert(stages && (stages.installation.status === 'passed' || stages.startup.status === 'passed'), 'installation report has no passed installation/startup check')
        if(check.admissionVersion!==2)assert(report.receiptPath === join(resolve(evidenceRoot), dirname(check.report), 'home', 'dsh-med', 'receipts', check.installationId + '.json'), 'installation receipt escaped the check environment')
        else assert(report.receiptFile==='receipt.json','Formal evidence requires a relative receipt snapshot')
        const receipt = await readIntakeFile(check.admissionVersion===2 ? join(evidenceRoot,dirname(check.report),'receipt.json') : report.receiptPath, false)
        assert(receipt && createHash('sha256').update(receipt).digest('hex') === report.receiptSha256, 'user installation receipt changed')
        const actual = JSON.parse(receipt.toString('utf8'))
        assert(actual.installationId === check.installationId && actual.installedPath === check.installedPath && actual.plan.requestedSource === check.source, 'user installation receipt identity mismatch')
        assert(actual.plan.resolvedSource === report.outcome.plan.resolvedSource && actual.plan.resolvedSource === stages.subject.resolvedSource && actual.plan.type === row.entry.type, 'installation receipt and stage source differ')
      }
    }
  }
  const entries = inventories.flatMap(i => i.entries).sort((a, b) => a.id.localeCompare(b.id))
  assert(new Set(entries.map(r => r.id)).size === entries.length, 'Entry exists in both candidate and Formal inventories')
  return {_locked: inventories.some(i => i._locked), entries}
}

/** 数据：用户目录；算法：为公开读取生成完整联合摘要，缺失集合视为空，损坏或链接文件明确失败。 */
export async function loadUserInventory(root = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}): Promise<UserInventory> {
  const contents = await loadUserInventoryContents(root, options)
  return {...contents, schemaVersion: 1, kind: 'dsh-med-user-inventory', digest: inventoryDigest(contents.entries)}
}

/** 数据：单条真实检查结果；算法：在原集合锁内核对源版本、原子保存投影与摘要，不修改来源材料。 */
export async function saveUserInstallationCheck(id: string, version: string, check: UserInstallationCheck, root = defaultUserInventoryRoot()): Promise<void> {
  await withIntakeFileLock(join(root, '.inventory.lock'), async assertOwned => {
    const current = await loadUserInventoryContents(root)
    assert(!current._locked, 'user inventory is LOCKED')
    const row = current.entries.find(row => row.id === id)
    assert(row?.version === version, 'user Entry changed during installation check')
    const targetRegistry = {implementations: row.relations.map(relation => ({id: relation.to, ...relation.target}))} as CapabilityRegistry
    const base = normalizeUserEntry({entry: row.raw, capabilities: row.capabilities, relations: row.relations, materials: row.materials}, row.origin, targetRegistry)
    const changed = withInstallationCheck(base, check)
    parseUserInventory({_locked: false, schemaVersion: 1, kind: 'dsh-med-user-inventory', entries: [changed], digest: inventoryDigest([changed])})
    // 当前集合刚完整校验，仅替换已校验的目标记录，其余对象原样保留；总摘要仍重新计算。
    const entries = current.entries.map(row => row.id === id ? changed : row)
    // 两个持久化索引由写入器分别计算完整摘要，不生成未被消费的中间合并摘要。
    await writeInventoryStores({_locked:current._locked,entries},root,assertOwned)
  }, entryWriterWaitMs())
}
/** 数据：生成工具的结构化调用事实；算法：按 API 操作/有序组合去重，忽略文案和分页，保留业务参数及版本边界。 */
function generatedCapabilityKey(row: UserEntry): string | null {
  if (row.origin !== 'production-api') return null
  const raw = row.raw
  if (raw.route === 'api' && row.entry.type === 'skill' && raw.apiOperation) {
    const op = object(raw.apiOperation, 'API operation'), url = new URL(text(op.url,'API operation URL',4000))
    assert(op.method === 'GET' && ['public','bearer'].includes(String(op.auth)) && url.protocol === 'https:' && !url.username && !url.password && !url.hash, 'invalid API operation identity')
    const query = object(op.query ?? {},'API operation query')
    assert(Object.values(query).every(value => ['string','number','boolean'].includes(typeof value)), 'invalid API operation query values')
    // 业务筛选/投影不能丢失；仅忽略分页大小及位置，避免合并不同数据口径。
    const parameters = Object.fromEntries(Object.entries(query).filter(([key]) => !['$limit','$offset','limit','offset','page','page_size'].includes(key)))
    return snapshotDigest({type:row.entry.type,method:op.method,url:url.href,auth:op.auth,query:parameters})
  }
  if (raw.route === 'existing' && raw.composition) {
    const composition = object(raw.composition,'composition identity')
    if (composition.kind === 'dsh-med-entry-composition') return snapshotDigest({type:row.entry.type,query:composition.question,steps:composition.steps})
  }
  return null
}

/** 数据：新增批次、当前原生关系与 apply；算法：先预览、再锁内原子追加；重复相同版本幂等，冲突与锁定不覆盖。 */
export async function addUserEntries(raw: unknown, options: {apply: boolean; root?: string; registry?: CapabilityRegistry; origin?: UserEntry['origin']; materials?: unknown}): Promise<{status: string; path: string; entryIds: string[]; addedEntryIds: string[]; reusedEntryIds: string[]; digest: string}> {
  const root = options.root ?? defaultUserInventoryRoot(), source = object(raw, 'user Entry input'), list = source.entries ?? [source]
  assert(Array.isArray(list) && list.length > 0 && list.length <= 200, 'user add requires 1..200 entries')
  if (source.missing !== undefined) assert(Array.isArray(source.missing) && !source.missing.length, 'production receipt still has missing materials')
  const incoming: UserEntry[] = []; let bytes = 0
  for (const value of list) {const row = normalizeUserEntry(value, options.origin ?? 'file', options.registry, options.materials); bytes += Buffer.byteLength(JSON.stringify(row)); assert(bytes <= 64 * 1024 * 1024, 'user Entry batch exceeds 64 MiB'); incoming.push(row)}
  assert(new Set(incoming.map(row => row.id)).size === incoming.length, 'duplicate user Entry identities in input')
  let entryIds: string[] = [], addedEntryIds: string[] = [], reusedEntryIds: string[] = []
  const append = (current: Pick<UserInventory, '_locked' | 'entries'>): UserInventory => {
    entryIds = []; addedEntryIds = []; reusedEntryIds = []
    assert(current._locked === false, 'user inventory is LOCKED; refusing to overwrite it')
    // 输入可能在等待库存锁时被调用方修改，须在本次合并时重新核对，而非复用预览判断。
    parseUserInventory({_locked: false, schemaVersion: 1, kind: 'dsh-med-user-inventory', entries: incoming, digest: inventoryDigest(incoming)})
    const rows = new Map(current.entries.map(row => [row.id, row]))
    const keys = new Map<string, UserEntry>()
    for (const row of current.entries) {const key = generatedCapabilityKey(row); if (key && !keys.has(key)) keys.set(key,row)}
    for (const row of incoming) {
      const old = rows.get(row.id); assert(!old || old.version === row.version, 'user Entry already exists with a different version; add a distinct stable_id')
      const key = generatedCapabilityKey(row), existing = old ?? (key ? keys.get(key) : undefined)
      if (existing) {entryIds.push(existing.id); reusedEntryIds.push(existing.id)}
      else {rows.set(row.id,row); if (key) keys.set(key,row); entryIds.push(row.id); addedEntryIds.push(row.id)}
    }
    entryIds = [...new Set(entryIds)]; addedEntryIds = [...new Set(addedEntryIds)]; reusedEntryIds = [...new Set(reusedEntryIds)].filter(id => !addedEntryIds.includes(id))
    const entries = addedEntryIds.length ? [...rows.values()].sort((a, b) => a.id.localeCompare(b.id)) : current.entries
    return {_locked: false, schemaVersion: 1, kind: 'dsh-med-user-inventory', entries, digest: inventoryDigest(entries)}
  }
  let next: UserInventory
  if (!options.apply) next = append(await loadUserInventoryContents(root))
  else {
    await assertIntakePath(root); await mkdir(root, {recursive: true}); await assertIntakePath(root)
    next = await withIntakeFileLock(join(root, '.inventory.lock'), async assertOwned => {
      const current = await loadUserInventoryContents(root), next = append(current)
      for (const id of entryIds) await materializeUserPlugin(next.entries.find(row => row.id === id)!, root)
      if (!addedEntryIds.length) return next
      // 两次读取均完整核验。直接逐字段比较集合，避免为未被返回的中间视图散列全文。
      const latest = await loadUserInventoryContents(root); assert(latest._locked === false && isDeepStrictEqual(latest.entries, current.entries), 'user inventory changed during add')
      await writeInventoryStores(next,root,assertOwned)
      return next
    }, entryWriterWaitMs())
    new my_logger('user_inventory').info('added', {entries: incoming.length, digest: next.digest})
  }
  return {status: options.apply ? 'added' : 'preview', path: userInventoryPath(root), entryIds, addedEntryIds, reusedEntryIds, digest: next.digest}
}
/** 数据：当前原生图及用户集合；算法：在内存追加身份、能力和自报关系，原生关系/字段逐字保留。 */
export function withUserInventory(native: CapabilityRegistry, inventory: UserInventory, path = userInventoryPath()): CapabilityRegistry {
  if (!inventory.entries.length) return native
  const next = structuredClone(native), existing = new Map(native.implementations.map(row => [row.id, row]))
  const declarations: NonNullable<CapabilityRegistry['userInventory']>['declarations'] = []
  for (const row of inventory.entries) {
    assert(!existing.has(row.id), 'user Entry ID collides with native inventory')
    const entry = row.entry, ids: string[] = [], paperAdmission = paperMechanismAdmission(row)
    const identify = capabilityIdentity(entry, row.capabilities)
    for (const rawClaim of row.capabilities) {
      const claim = paperMechanismCapability(row, rawClaim, paperAdmission)
      const contractDigest = snapshotDigest(claim), id = identify(claim.task, contractDigest)
      next.capabilities.push({id, implementationId: entry.id, ...claim, contractDigest}); ids.push(id)
      const evidence = {kind: 'user-declaration' as const, source: path + '#' + entry.id, contentSha256: createHash('sha256').update(claim.task).digest('hex'), locator: null, quote: claim.task}
      const relationId = 'rel:' + snapshotDigest([entry.id, id, row.version]).slice(0, 40)
      next.relations.push({id: relationId, type: 'provides', from: entry.id, to: id, evidence, condition: null, observed: false})
      declarations.push({id: relationId, source: evidence.source, content: claim.task, sha256: evidence.contentSha256})
    }
    next.implementations.push({...(entry.harness ? {harness: entry.harness} : {}), id: entry.id, semanticId: row.stableId, type: entry.type, name: entry.name, description: entry.description, tags: entry.categories, source: entry.source, componentId: entry.componentId, selection: entry.selection ?? null, callable: !!entry.install, planned: false, capabilities: ids, userEntry: {stableId: row.stableId, version: row.version, ...(paperAdmission ? {paperAdmission} : {})}})
  }
  const targets = new Map(next.implementations.map(row => [row.id, row]))
  for (const row of inventory.entries) for (const relation of row.relations) {
    const target = targets.get(relation.to)
    const composition = row.raw.composition as {kind?: string; steps?: Array<{entryId: string; userVersion: string | null}>} | undefined
    const member = composition?.kind === 'dsh-med-entry-composition' && Array.isArray(composition.steps) ? composition.steps.find(step => step && typeof step === 'object' && step.entryId === relation.to) : undefined
    if (!target || snapshotDigest({source: target.source, componentId: target.componentId}) !== snapshotDigest(relation.target) || member && member.userVersion !== (target.userEntry?.version ?? null)) {
      next.unresolved.push({from: row.id, tool: relation.to, source: relation.evidence.source, reason: 'user relation target version changed; review again'}); continue
    }
    const evidence: CapabilityRelation['evidence'] = {kind: 'user-declaration', source: relation.evidence.source, contentSha256: createHash('sha256').update(relation.evidence.content).digest('hex'), locator: null, quote: relation.evidence.quote}
    const id = 'rel:' + snapshotDigest([row.id, relation, row.version]).slice(0, 40)
    next.relations.push({id, type: relation.type, from: row.id, to: relation.to, condition: relation.condition, evidence, observed: false})
    declarations.push({id, source: evidence.source, content: relation.evidence.content, sha256: evidence.contentSha256})
  }
  next.userInventory = {path, digest: inventory.digest, entryIds: inventory.entries.map(row => row.id), nativeDigest: snapshotDigest(native), declarations}
  return parseCapabilityRegistry(next)
}
/** 数据：联合视图；算法：恢复完全相同的原生图供旧证据校验，不把用户声明混进原审核摘要。 */
export function nativeRegistry(registry: CapabilityRegistry): CapabilityRegistry {
  registry = withoutGeneratedComponents(withoutRuntimeControls(registry))
  if (!registry.userInventory) return withoutNativePluginRegistry(registry)
  const {userInventory, ...body} = registry, ids = new Set(userInventory.entryIds)
  const capabilities = body.capabilities.filter(row => !ids.has(row.implementationId)), capIds = new Set(capabilities.map(row => row.id))
  const native = {...body, implementations: body.implementations.filter(row => !ids.has(row.id)), capabilities, relations: body.relations.filter(row => !ids.has(row.from) && !ids.has(row.to)), unresolved: body.unresolved.filter(row => !ids.has(row.from)), bindings: body.bindings.filter(row => capIds.has(row.from) && capIds.has(row.to))}
  assert(snapshotDigest(native) === userInventory.nativeDigest, 'native relation snapshot changed in the user inventory view'); return withoutNativePluginRegistry(native)
}
