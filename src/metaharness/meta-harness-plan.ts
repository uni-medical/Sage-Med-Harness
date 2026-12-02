// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, rename, unlink, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {loadSearchSnapshot, prepareSearch, type SearchEntry, type SearchSnapshot} from '../search/search-cli.js'
import {assertSearchId, assertSearchRecordCurrent, loadSearchRecord, saveSearchRecord, type SearchRecord} from '../search/search-record.js'
import {entryAddQueryCommand, EntryAddDraftOperationError, loadEntryAddDraft, type EntryAddDraftView} from '../authoring/entry-add-draft.js'
import {assertIntakePath} from '../entry/entry-intake-state.js'
import {loadApiProfile} from '../cli/api-config-cli.js'
import {callOriginalEntryApi} from '../authoring/entry-edit-cli.js'
import {my_logger} from '../shared/my-logger.js'
import type {CatalogUnitEntry} from '../entry/entry-index.js'
import {createHarnessInstallManifest, isHarnessEntryInstallable} from './meta-harness-install.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {generatedSkillArtifact, type GeneratedSkillArtifact} from '../authoring/generated-skill-install.js'
import {generatedPluginArtifact, type GeneratedPluginArtifact} from '../authoring/generated-plugin-install.js'
import {generatedMcpArtifact, type GeneratedMcpArtifact} from '../authoring/generated-mcp-install.js'
import {writeHarnessHandoff} from './meta-harness-handoff.js'
import {describeHarnessCliInstallation} from './meta-harness-cli-install.js'

export interface HarnessGoal {id: string; query: string; purpose: string; dependsOn: string[]}
export interface HarnessStep extends HarnessGoal {searchIds: string[]; entryIds: string[]; gaps: string[]; reason: string; continueSearch?: boolean; nextQuery?: string}
export interface HarnessSelection {goalId: string; entryId: string; entryDigest: string; searchId?: string; draftId?: string}
export interface HarnessDecision {
  round: number; goalId: string; query: string; draftId: string | null
  decision: 'pending' | 'y' | 'n' | 'failed'; reason: string; improvement: string; entryIds: string[]
  searchQuery?: string; addedEntryIds?: string[]; reusedEntryIds?: string[]
  candidateSummary?: string
  modelDecision?: {accept: boolean; minimumSatisfied: boolean; reason: string}
}
export interface HarnessProfile {
  _locked: false; schemaVersion: 1; kind: 'dsh-med-metaharness-profile'; id: string
  task: string; status: 'planning' | 'planned' | 'blocked'; createdAt: string; directory: string
  steps: HarnessStep[]; searches: Array<{goalId: string; record: SearchRecord}>; entries: SearchEntry[]; entryIds: string[]
  decisions: HarnessDecision[]; rounds: number; gaps: string[]; executionGaps: string[]
  selectionEvidence?: HarnessSelection[]; selectionChanges?: Array<{entryId: string; reason: string}>; stopReason?: string
  bindings: Array<{entryId: string; sourceRevision: string; componentId: string; selection: string | null; installation: unknown}>
  relations: Array<{entryId: string; dependencies: unknown[]}>
  runtime: {kind: 'dsh-harness'; status: 'not-prepared'; automaticExecution: false}
}
export interface HarnessPlanServices {
  model(stage: 'decompose' | 'assess' | 'review' | 'refine', input: unknown): Promise<unknown>
  snapshot(): Promise<SearchSnapshot>
  saveSearch(record: SearchRecord): Promise<SearchRecord>
  loadSearch(id: string): Promise<SearchRecord>
  add(queries: string[], options: Map<string, string>, apply: boolean): Promise<EntryAddDraftView>
  catalogEntries?(): Promise<CatalogUnitEntry[]>
}

/** 数据：未知模型 JSON；算法：只接收普通对象，拒绝数组和原型对象。 */
function object(value: unknown): Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype, 'invalid Harness model object')
  return value as Record<string, unknown>
}
/** 数据：模型文本；算法：限制长度和控制字符，保持 query 可直接复用 search。 */
function text(value: unknown, label: string, maximum = 4000): string {
  assert(typeof value === 'string' && value.trim() && value.length <= maximum && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value), 'invalid Harness ' + label)
  return value.replace(/[\r\n\t]+/g, ' ').trim()
}
/** 数据：模型数组；算法：验证每项文本并限制总项数，拒绝静默截断。 */
function strings(value: unknown, label: string, maximum = 20): string[] {
  assert(Array.isArray(value) && value.length <= maximum, 'invalid Harness ' + label)
  const result = value.map(item => text(item, label))
  assert(new Set(result).size === result.length, 'duplicate Harness ' + label)
  return result
}
/** 数据：任务分解；算法：保留步骤用途，限制图规模并只允许引用前序步骤。 */
export function parseHarnessGoals(value: unknown): HarnessGoal[] {
  const goals = object(value).goals
  assert(Array.isArray(goals) && goals.length > 0 && goals.length <= 8, 'Harness requires 1..8 goals')
  const seen = new Set<string>()
  return goals.map(value => {
    const row = object(value), id = text(row.id, 'goal ID', 64)
    assert(/^[a-z][a-z0-9-]*$/.test(id) && !seen.has(id), 'invalid or duplicate Harness goal ID')
    const query = text(row.query, 'query', 1200), purpose = text(row.purpose, 'purpose')
    assert(query.length >= 2, 'Harness query requires at least two characters')
    const dependsOn = strings(row.dependsOn ?? [], 'dependencies', 8)
    assert(dependsOn.every(parent => seen.has(parent)), 'Harness dependency must name an earlier goal')
    seen.add(id)
    return {id, query, purpose, dependsOn}
  })
}
/** 数据：模型选集和原始候选；算法：逐步骤核对 ID 闭包，不允许省略目标或编造 Entry。 */
function assessSteps(value: unknown, goals: HarnessGoal[], searches: HarnessProfile['searches'], previous: HarnessStep[] = [], changes: NonNullable<HarnessProfile['selectionChanges']> = []): HarnessStep[] {
  const rows = object(value).steps
  assert(Array.isArray(rows) && rows.length === goals.length, 'Harness assessment must cover every goal')
  const seen = new Set<string>()
  const parsed = rows.map(value => {
    const row = object(value), id = text(row.id, 'assessment ID', 64)
    assert(goals.some(goal => goal.id === id) && !seen.has(id), 'unknown or duplicate Harness assessment goal')
    seen.add(id)
    const search = searches.find(search => search.goalId === id)!, proposed = strings(row.entryIds, 'selected Entries', 20)
    const retained = previous.find(step => step.id === id)?.entryIds ?? []
    const known = new Set(previous.flatMap(step => step.entryIds))
    assert(proposed.every(id => known.has(id) || searches.some(search => search.record.candidates.some(candidate => candidate.entryId === id))), 'Harness selected Entry outside saved search results')
    const replacements = row.replacements ?? []
    assert(Array.isArray(replacements) && replacements.length <= 20,'invalid Harness replacements')
    const removed = new Set<string>()
    for (const value of replacements) {
      const replacement = object(value), from = text(replacement.from,'replacement source'), to = text(replacement.to,'replacement target')
      assert(retained.includes(from) && proposed.includes(to) && from !== to && !proposed.includes(from) && !removed.has(from),'replacement must name a retained Entry and a selected alternative')
      removed.add(from); changes.push({entryId:from,reason:'替换为 ' + to + '：' + text(replacement.reason,'replacement reason')})
    }
    const entryIds = [...new Set([...retained.filter(id => !removed.has(id)),...proposed])]
    assert(entryIds.length <= 20,'Harness step exceeds 20 retained Entries')
    const gaps = strings(row.gaps, 'gaps')
    if (!entryIds.length && !gaps.length) gaps.push('没有满足需求的 Entry')
    const searchIds = [...new Set([search.record.queryId, ...searches.filter(search => search.record.candidates.some(candidate => entryIds.includes(candidate.entryId))).map(search => search.record.queryId)])]
    assert(row.continueSearch === undefined || typeof row.continueSearch === 'boolean','invalid continueSearch')
    const continueSearch = gaps.length > 0 && row.continueSearch !== false
    const nextQuery = row.nextQuery === undefined || row.nextQuery === '' ? '' : text(row.nextQuery,'next search direction',1200)
    return {...goals.find(goal => goal.id === id)!, searchIds, entryIds, gaps, reason: text(row.reason, 'assessment reason'), continueSearch, nextQuery}
  })
  return goals.map(goal => parsed.find(step => step.id === goal.id)!)
}
/** 数据：产物元信息；算法：只接受已生成且有来源、材料和 Skill/MCP 回执的候选，再交给 AI 评估语义。 */
function candidateReady(view: EntryAddDraftView): void {
  assert(view.draft.status === 'produced' && !view.draft.missing.length, 'add did not produce a complete candidate: ' + view.draft.missing.join('；'))
  const frozenComposition = view.review.entries.length === 1 && object(view.review.entries[0]).route === 'existing' && !!object(view.review.entries[0]).composition
  assert((view.draft.sources.length || frozenComposition) && view.materialFiles.length && view.review.entries.length, 'add candidate lacks sources, materials or Entries')
  assert(view.review.entries.every(raw => {
    const row = object(raw), entry = row.entry ? object(row.entry) : row
    return ['skill', 'mcp'].includes(String(entry.type))
  }), 'automatic adoption requires Skill or MCP Entries')
}
/** 数据：异常；算法：在写入日志与 Profile 前去除常见令牌及控制字符。 */
function failure(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 4000)
}
/** 数据：模型阶段和个人 Entry 服务配置；算法：共用服务中的真实模型，不读取或复制模型密钥。 */
async function callPlannerModel(stage: 'decompose' | 'assess' | 'review' | 'refine', input: unknown): Promise<unknown> {
  const configured = await loadApiProfile('entry-service')
  const base = process.env.DSH_MED_ENTRY_API_URL ?? configured.baseUrl
  const tokenName = process.env.DSH_MED_ENTRY_API_TOKEN_ENV ?? (new URL(base).origin === new URL(configured.baseUrl).origin ? configured.keyEnv : null)
  assert(!tokenName || /^[A-Z][A-Z0-9_]*$/.test(tokenName) && process.env[tokenName], 'Entry service credential reference is unset')
  return callOriginalEntryApi(base, 'research', stage === 'refine' ? {operation:'entry-search',...object(input)} : {operation: 'metaharness', stage, context: input}, tokenName ? process.env[tokenName] : undefined)
}
export const defaultHarnessPlanServices: HarnessPlanServices = {
  model: callPlannerModel, snapshot: loadSearchSnapshot, saveSearch: saveSearchRecord,
  loadSearch: loadSearchRecord, add: entryAddQueryCommand,
}

/** 数据：步骤、当前快照和可注入服务；算法：使用与 search 完全相同的排序、50 项上限和查询记录。 */
async function searchGoals(goals: HarnessGoal[], snapshot: SearchSnapshot, services: HarnessPlanServices, queries: Map<string,string> = new Map()): Promise<HarnessProfile['searches']> {
  const searches: HarnessProfile['searches'] = []
  for (const goal of goals) {
    const query = queries.get(goal.id) ?? goal.query
    const prepared = prepareSearch(snapshot, query)
    searches.push({goalId: goal.id, record: await services.saveSearch(prepared.record)})
  }
  await snapshot.assertCurrent()
  return searches
}
/** 数据：已评估步骤和当前快照；算法：固定选中 Entry 及来源，分别记录能力缺口和运行准备缺口。 */
function selectEntries(profile: HarnessProfile, snapshot: SearchSnapshot): void {
  const ids = [...new Set(profile.steps.flatMap(step => step.entryIds))]
  assert(ids.length <= 50, 'Harness exceeds 50 selected Entries')
  profile.entries = ids.map(id => {
    const entry = snapshot.entries.find(entry => entry.id === id)
    assert(entry?.trust === 'formal' && entry.searchable && !entry.planned, 'Harness selected Entry is not Formal, unavailable or excluded')
    return structuredClone(entry)
  })
  profile.entryIds = profile.entries.map(entry => entry.id)
  profile.gaps = profile.steps.flatMap(step => step.gaps.map(gap => step.id + ': ' + gap))
  profile.executionGaps = ['dsh-harness 尚未加载 Profile、准备依赖或执行任务']
  for (const entry of profile.entries) {
    if (entry.trust !== 'formal') profile.executionGaps.push(entry.id + ': 采纳不授予 Formal 或运行资格')
    if (!entry.availability.installationRoute) profile.executionGaps.push(entry.id + ': 尚无安装绑定')
  }
}

/** 数据：真实搜索记录、先前选集及未通过校验的模型回复；算法：仅保留当前记录中的 Formal ID，必要时返回每步首个检索候选并明确未评估。 */
function recoverSteps(profile: HarnessProfile, goals: HarnessGoal[], answer: unknown, snapshot: SearchSnapshot): HarnessStep[] {
  const allowed = new Set([...profile.searches.flatMap(search => search.record.candidates.map(row => row.entryId)),...(profile.selectionEvidence ?? []).map(row => row.entryId)])
  const rows = answer && typeof answer === 'object' && Array.isArray((answer as {steps?: unknown}).steps) ? (answer as {steps: unknown[]}).steps : []
  const selected = new Set<string>()
  return goals.map(goal => {
    const previous = profile.steps.find(step => step.id === goal.id)
    const raw = rows.find(value => value && typeof value === 'object' && (value as {id?: unknown}).id === goal.id) as {entryIds?: unknown} | undefined
    const valid = (values: unknown): string[] => Array.isArray(values) ? [...new Set(values.filter((id): id is string => typeof id === 'string' && allowed.has(id)))].slice(0, 20) : []
    const retained = valid(previous?.entryIds).filter(id => {
      const before = profile.entries.find(entry => entry.id === id), current = snapshot.entries.find(entry => entry.id === id)
      return before && current && snapshotDigest(before) === snapshotDigest(current)
    }), proposed = retained.length ? retained : valid(raw?.entryIds)
    const search = profile.searches.find(search => search.goalId === goal.id)
    const candidates = proposed.length ? proposed : (search?.record.candidates.slice(0, 1).map(row => row.entryId) ?? [])
    const entryIds = candidates.filter(id => {if (!selected.has(id) && selected.size >= 50) return false; selected.add(id); return true})
    const assessed = retained.length > 0 && retained.length === previous?.entryIds.length
    const gaps = [...(previous?.gaps ?? []), ...(assessed ? [] : ['评估未完成；返回真实检索候选，能力覆盖待核对'])]
    const searchIds = [...new Set([...(search ? [search.record.queryId] : []), ...profile.searches.filter(search => search.record.candidates.some(row => entryIds.includes(row.entryId))).map(search => search.record.queryId)])]
    return {...goal, entryIds, searchIds, gaps, reason: assessed ? previous!.reason : '保留合法模型候选或真实搜索首项；未确认完整满足任务'}
  })
}

/** 数据：真实目录绑定与关系档案；算法：保存明确安装目标和依赖事实，缺失或未选依赖作为执行缺口，不擅自授予运行资格。 */
async function bindDirectory(profile: HarnessProfile, snapshot: SearchSnapshot, products: CatalogUnitEntry[]): Promise<void> {
  const selected = new Set(profile.entries.map(entry => entry.id))
  for (const entry of profile.entries) {
    const product = products.find(product => product.id === entry.id)
    assert(product && product.trust === 'formal' && snapshotDigest(product.source) === snapshotDigest(entry.source), 'Harness installation binding disappeared or changed')
    profile.bindings.push({entryId: product.id, sourceRevision: product.source.revision, componentId: product.componentId, selection: product.selection ?? null, installation: product.install ?? null})
  }
  if (!snapshot.registry || !profile.entries.length) return
  const {createDirectoryQueryServices} = await import('../directory/directory-query-services.js')
  const services = await createDirectoryQueryServices({registry: snapshot.registry})
  try {
    for (const entry of profile.entries) {
      try {
        const observation = await services.inspectRelations(entry.id)
        const context = object(observation.context), graph = object(context.dependencyContext)
        assert(Array.isArray(graph.edges), 'missing dependency edges')
        const dependencies = graph.edges.map(object).filter(edge => edge.from === entry.id)
        profile.relations.push({entryId: entry.id, dependencies})
        for (const edge of dependencies) {
          if (edge.origin === 'source-declaration' && edge.necessity === 'required' && !selected.has(String(edge.to))) {
            profile.executionGaps.push(entry.id + ': 需要核对或准备依赖 ' + String(edge.to) + (edge.condition ? '（条件依赖）' : ''))
          }
        }
      } catch (error) {profile.executionGaps.push(entry.id + ': 依赖档案核对未完成：' + failure(error))}
    }
    await services.checkSnapshot()
  } finally {await services.close?.()}
}

/** 数据：跨轮保留依据及当前目录；算法：核对真实原搜索或已采纳草稿和当前版本，不能把保留项伪装成新搜索命中。 */
export async function validateHarnessSelections(profile: HarnessProfile, snapshot: SearchSnapshot, readSearch = loadSearchRecord, readDraft = loadEntryAddDraft): Promise<Set<string>> {
  const pins = profile.selectionEvidence ?? [], seen = new Set<string>(), verified = new Set<string>()
  assert(Array.isArray(pins) && pins.length <= 160,'invalid retained selection evidence')
  for (const pin of pins) {
    assert(pin && typeof pin.entryId === 'string' && typeof pin.goalId === 'string' && /^[a-f0-9]{64}$/.test(pin.entryDigest),'invalid retained selection identity')
    const key = pin.goalId + '\0' + pin.entryId
    assert(!seen.has(key) && profile.steps.some(step => step.id === pin.goalId && step.entryIds.includes(pin.entryId)),'invalid retained selection step');seen.add(key)
    const entry = snapshot.entries.find(row => row.id === pin.entryId)
    assert(entry?.trust === 'formal' && entry.searchable && !entry.planned && snapshotDigest(entry) === pin.entryDigest && profile.entries.some(row => row.id === pin.entryId && snapshotDigest(row) === pin.entryDigest),'retained Entry version or eligibility changed')
    assert(Boolean(pin.searchId) !== Boolean(pin.draftId),'selection needs one original search or adoption')
    if (pin.searchId) {
      assertSearchId(pin.searchId)
      const record = await readSearch(pin.searchId)
      assert(record.candidates.some(row => row.entryId === pin.entryId && snapshotDigest(row.source) === snapshotDigest(entry.source)),'original search did not contain retained Entry source')
    } else {
      const draft = await readDraft(pin.draftId!)
      assert(draft.status === 'produced' && draft.additionApprovedDigest && draft.localInventory?.status === 'added' && 'entryIds' in draft.localInventory && draft.localInventory.entryIds.includes(pin.entryId),'retained Entry has no approved adoption')
    }
    verified.add(pin.entryId)
  }
  return verified
}

/** 数据：一个任务或多个搜索编号；算法：自动规划、真实搜索和最多三轮有审阅的 add，原子保存每次进展。 */
export async function createHarnessProfile(
  request: {task?: string; searchIds?: string[]; out?: string},
  services: HarnessPlanServices = defaultHarnessPlanServices,
): Promise<HarnessProfile> {
  assert(Boolean(request.task) !== Boolean(request.searchIds?.length), 'provide a task or search IDs')
  const task = request.task ? text(request.task, 'task', 1200) : ''
  assert(!task || task.length >= 2, 'Harness task requires at least two characters')
  const searchIds = request.searchIds ?? []
  assert(searchIds.length <= 16 && new Set(searchIds).size === searchIds.length, 'provide at most 16 unique search IDs')
  searchIds.forEach(assertSearchId)
  const id = 'm-' + randomUUID().replaceAll('-', '').slice(0, 20)
  const directory = resolve(request.out ?? join(process.cwd(), 'metaharnesses', id))
  const cliInstallation = await describeHarnessCliInstallation(directory)
  await assertIntakePath(directory)
  await mkdir(resolve(directory, '..'), {recursive: true})
  await assertIntakePath(directory)
  await mkdir(directory) // Reserve before any model calls or inventory writes; never overwrite an existing directory.
  const profile: HarnessProfile = {
    _locked: false, schemaVersion: 1, kind: 'dsh-med-metaharness-profile', id, task, status: 'planning',
    createdAt: new Date().toISOString(), directory, steps: [], searches: [], entries: [], entryIds: [], decisions: [], rounds: 0,
    gaps: [], executionGaps: [], bindings: [], relations: [], runtime: {kind: 'dsh-harness', status: 'not-prepared', automaticExecution: false},
  }
  const logger = new my_logger('metaharness')
  const queries = new Map<string,string>(), triedDirections = new Set<string>()
  const directionKey = (value: string) => value.toLowerCase().replace(/\s+/g,' ').trim()
  profile.selectionEvidence = []; profile.selectionChanges = []
  let products: CatalogUnitEntry[] = []
  const artifacts = new Map<string, GeneratedSkillArtifact | GeneratedPluginArtifact | GeneratedMcpArtifact>()
  let snapshot: SearchSnapshot | undefined, goals: HarnessGoal[] = [], lastAssessment: unknown
  /** 数据：已选版本与新快照；算法：只淘汰版本或资格失效的项，排名变化不导致丢失。 */
  const refreshSelections = (current: SearchSnapshot) => {
    const invalid = new Set<string>()
    profile.selectionEvidence = profile.selectionEvidence!.filter(pin => {
      const entry = current.entries.find(entry => entry.id === pin.entryId)
      const valid = entry?.trust === 'formal' && entry.searchable && !entry.planned && snapshotDigest(entry) === pin.entryDigest
      if (!valid && !invalid.has(pin.entryId)) {invalid.add(pin.entryId);profile.selectionChanges!.push({entryId:pin.entryId,reason:'来源、内容版本或搜索资格已变化'})}
      return valid
    })
    profile.steps = profile.steps.map(step => ({...step,entryIds:step.entryIds.filter(id => !invalid.has(id)),...(step.entryIds.some(id => invalid.has(id)) ? {gaps:[...step.gaps,'已选能力版本或资格失效，需要重新评估'],continueSearch:true} : {})}))
  }
  /** 数据：已核对选集及真实搜索/采纳；算法：记录最初依据，跨轮复用不伪造搜索命中。 */
  const rememberSelections = (current: SearchSnapshot) => {
    const selected = new Set(profile.steps.flatMap(step => step.entryIds.map(id => step.id + '\0' + id)))
    const previousEvidence = [...profile.selectionEvidence!]
    profile.selectionEvidence = profile.selectionEvidence!.filter(pin => selected.has(pin.goalId + '\0' + pin.entryId))
    for (const step of profile.steps) for (const id of step.entryIds) {
      if (profile.selectionEvidence.some(pin => pin.goalId === step.id && pin.entryId === id)) continue
      const entry = current.entries.find(entry => entry.id === id)!
      const search = profile.searches.find(search => search.record.candidates.some(row => row.entryId === id))
      const adoption = profile.decisions.find(decision => decision.decision === 'y' && decision.entryIds.includes(id) && decision.draftId)
      const prior = previousEvidence.find(pin => pin.entryId === id)
      assert(search || adoption || prior,'selected Entry has no search or adoption evidence')
      profile.selectionEvidence.push({goalId:step.id,entryId:id,entryDigest:snapshotDigest(entry),...(search ? {searchId:search.record.queryId} : adoption ? {draftId:adoption.draftId!} : prior!.searchId ? {searchId:prior!.searchId} : {draftId:prior!.draftId!})})
    }
  }
  /** 数据：当前进展；算法：只替换本次新建目录中的自有 Profile，拒绝符号链接和中途锁定。 */
  const checkpoint = async () => {
    const target = join(directory, 'profile.json'), temporary = join(directory, '.' + randomUUID() + '.tmp')
    const installTarget = join(directory, 'install.json'), installTemporary = join(directory, '.' + randomUUID() + '.tmp')
    await assertIntakePath(target)
    const {readIntakeFile} = await import('../entry/entry-intake-state.js')
    const previous = await readIntakeFile(target, true, 16 * 1024 * 1024)
    if (previous) {const row = object(JSON.parse(previous.toString('utf8'))); assert(row._locked === false && row.id === id, 'Harness output is locked or replaced')}
    const previousInstall = await readIntakeFile(installTarget, true, 16 * 1024 * 1024)
    if (previousInstall) {const row = object(JSON.parse(previousInstall.toString('utf8'))); assert(row._locked === false && row.profileId === id && row.kind === 'dsh-med-metaharness-install', 'Harness install output is locked or replaced')}
    try {
      const bytes = JSON.stringify(profile, null, 2) + '\n'
      await writeFile(temporary, bytes, {flag: 'wx'})
      await writeFile(installTemporary, JSON.stringify(createHarnessInstallManifest(profile, bytes, products, undefined, artifacts, cliInstallation), null, 2) + '\n', {flag: 'wx'})
      await assertIntakePath(installTarget); await rename(installTemporary, installTarget)
      await assertIntakePath(target); await rename(temporary, target)
    } finally {
      for (const file of [temporary, installTemporary]) await unlink(file).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})
    }
  }
  await checkpoint()
  try {
    snapshot = await services.snapshot()
    if (searchIds.length) {
      for (const [index, searchId] of searchIds.entries()) {
        const record = await services.loadSearch(searchId)
        assertSearchRecordCurrent(record, snapshot)
        profile.searches.push({goalId: 'goal-' + (index + 1), record})
      }
      goals = profile.searches.map(search => ({id: search.goalId, query: search.record.query, purpose: search.record.query, dependsOn: []}))
      profile.task = goals.map(goal => goal.query).join('；')
    } else {
      goals = parseHarnessGoals(await services.model('decompose', {task, asOf: new Date().toISOString().slice(0, 10)}))
      profile.searches = await searchGoals(goals, snapshot, services)
    }
    for (const goal of goals) triedDirections.add(directionKey(goal.query))
    const assess = async () => {
      const candidates = profile.searches.map(search => ({
        ...goals.find(goal => goal.id === search.goalId)!, currentQuery:search.record.query,
        candidates: search.record.candidates.map(candidate => {
          const entry = snapshot!.entries.find(entry => entry.id === candidate.entryId)!
          return {id: entry.id, type: entry.type, name: entry.name, description: entry.description, capabilities: entry.capabilities, availability: entry.availability}
        }),
      }))
      const context = {task: profile.task, goals: candidates, selected:profile.entries, previousSteps:profile.steps}
      let answer = await services.model('assess', context)
      lastAssessment = answer
      const changes: NonNullable<HarnessProfile['selectionChanges']> = []
      try {profile.steps = assessSteps(answer, goals, profile.searches,profile.steps,changes)}
      catch (error) {
        answer = await services.model('assess', {...context, correction: {error: failure(error), previousResponse: answer, instruction: '上轮输出未通过结构或真实 ID 校验。逐字符复制给定候选的真实 ID；允许跨目标复用，禁止猜测或缩写。必须覆盖所有目标；没有候选时列出缺口。'}})
        lastAssessment = answer
        changes.length = 0
        profile.steps = assessSteps(answer, goals, profile.searches,profile.steps,changes)
      }
      profile.selectionChanges!.push(...changes)
      await snapshot!.assertCurrent(); selectEntries(profile, snapshot!); rememberSelections(snapshot!); await checkpoint()
    }
    await assess()
    for (let round = 1; task && profile.steps.some(step => step.gaps.length && step.continueSearch !== false) && round <= 3; round++) {
      profile.rounds = round
      const missing = profile.steps.filter(step => step.gaps.length && step.continueSearch !== false)
      const beforeIds = new Set(profile.entryIds), beforeGaps = profile.steps.reduce((sum,step) => sum + step.gaps.length,0)
      let fatal = false
      const awaitingFormal: string[] = []
      for (const goal of missing) {
        const addQuery = ('仅补齐能力：' + goal.gaps.join('；') + '。用途背景：' + goal.purpose).slice(0,1200)
        const history = profile.decisions.filter(decision => decision.goalId === goal.id)
        const previous = history.at(-1)
        const options = new Map<string, string>()
        const feedback = ['本轮仅补齐：' + goal.gaps.join('；'), '已经具备，不重复添加：' + profile.entries.map(entry => entry.id + ' ' + entry.name + '：' + entry.description.slice(0,300)).join('；').slice(0,12000)]
        if (goal.nextQuery) feedback.push('下一步搜索方向：' + goal.nextQuery)
        feedback.push(...history.filter(row => row.decision !== 'failed').map(row => row.reason + '；改进：' + row.improvement))
        options.set('--feedback',feedback.join('\n').slice(-19000))
        if (previous?.draftId && previous.query === addQuery) options.set('--parent-draft', previous.draftId)
        const decision: HarnessDecision = {round, goalId: goal.id, query: addQuery, draftId: null, decision: 'pending', reason: '', improvement: '', entryIds: []}
        profile.decisions.push(decision)
        logger.info('add_round', {round, goalId: goal.id})
        await checkpoint()
        try {
          const original = queries.get(goal.id) ?? goal.query
          const refined = object(await services.model('refine',{query:original,feedback}))
          const query = text(refined.query,'refined query',1200)
          assert(query.length >= 2 && directionKey(query) !== directionKey(original),'feedback must change the search query')
          decision.searchQuery = query; queries.set(goal.id,query)
          triedDirections.add(directionKey(query)); if (goal.nextQuery) triedDirections.add(directionKey(goal.nextQuery))
          options.set('--search-query',query)
          let candidate = await services.add([addQuery], options, false)
          decision.draftId = candidate.draft.draftId
          if (candidate.draft.status === 'awaiting-confirmation') candidate = await services.add([], new Map([['--draft', candidate.draft.draftId], ['--confirm', candidate.review.digest]]), true)
          if (['submitting', 'submission-unknown', 'production-incomplete'].includes(candidate.draft.status)) {
            fatal = true
            throw Error('生成结果待核查，禁止自动重复提交')
          }
          candidateReady(candidate)
          decision.candidateSummary = (candidate.draft.summary + ' ' + JSON.stringify(candidate.review.entries)).slice(0, 12000)
          const review = object(await services.model('review', {
            task: profile.task, goal, round, history, summary: candidate.draft.summary,
            sources: candidate.draft.sources, entries: candidate.review.entries, materials: candidate.materialFiles.map(file => ({path: file.path, sha256: file.sha256})),
            inputPreview: JSON.stringify(candidate.draft.input).slice(0, 24000),
          }))
          assert(typeof review.accept === 'boolean' && typeof review.minimumSatisfied === 'boolean', 'invalid Harness adoption decision')
          decision.reason = text(review.reason, 'adoption reason')
          decision.improvement = text(review.improvement, 'improvement')
          decision.modelDecision = {accept: review.accept, minimumSatisfied: review.minimumSatisfied, reason: decision.reason}
          const accept = review.minimumSatisfied && (review.accept || round === 3)
          if (accept && !review.accept) decision.reason = '第三轮满足最低要求，按自动采纳规则确认；AI 原判断：' + decision.reason
          decision.decision = accept ? 'y' : 'n'
          await checkpoint() // Persist the exact decision before registration.
          if (accept) {
            fatal = true // If registration fails, retain the exact approved draft instead of generating a duplicate.
            const adopted = await services.add([], new Map([['--draft', candidate.draft.draftId], ['--confirm', candidate.review.digest]]), true)
            assert(adopted.completed && adopted.draft.localInventory?.status === 'added' && 'entryIds' in adopted.draft.localInventory && adopted.draft.localInventory.entryIds.length, 'Entry registration did not succeed')
            decision.entryIds = [...adopted.draft.localInventory.entryIds]
            const local = adopted.draft.localInventory
            if ('addedEntryIds' in local) decision.addedEntryIds = [...local.addedEntryIds]
            if ('reusedEntryIds' in local) decision.reusedEntryIds = [...local.reusedEntryIds]
            snapshot = await services.snapshot(); refreshSelections(snapshot)
            const step = profile.steps.find(step => step.id === goal.id)!
            step.entryIds = [...new Set([...step.entryIds,...decision.entryIds.filter(id => {const entry=snapshot!.entries.find(entry=>entry.id===id);return entry?.trust==='formal' && entry.searchable && !entry.planned})])]
            selectEntries(profile,snapshot); rememberSelections(snapshot)
            fatal = false
            logger.info('adopted', {round, goalId: goal.id, entryIds: decision.entryIds})
          }
        } catch (error) {
          decision.decision = 'failed'; decision.reason = failure(error); decision.improvement = '根据失败原因修正资料、工具绑定或服务配置后重新检索'
          if (error instanceof EntryAddDraftOperationError) {
            decision.draftId = error.draftId
            const draft = await loadEntryAddDraft(error.draftId)
            fatal = ['submitting', 'submission-unknown', 'production-incomplete'].includes(draft.status) || !!draft.additionApprovedDigest
          }
        }
        await checkpoint()
        if (fatal) break
      }
      // Any adoption changes the shared inventory snapshot: refresh ALL queries, not only the missing goal.
      snapshot = await services.snapshot(); refreshSelections(snapshot)
      for (const decision of profile.decisions.filter(row => row.round === round && row.decision === 'y')) {
        awaitingFormal.push(...decision.entryIds.filter(id => snapshot!.entries.find(entry => entry.id === id)?.trust !== 'formal'))
      }
      const previousSearches = profile.searches
      profile.searches = await searchGoals(goals, snapshot, services, queries)
      try {await assess()} catch (error) {profile.searches = previousSearches; throw error}
      if (awaitingFormal.length) {profile.gaps.push('新增 Entry 已登记，待晋级 Formal 后才能检索和组装：' + awaitingFormal.join('、')); break}
      if (fatal) {profile.gaps.push('存在待核查的生成或登记结果，禁止自动重复提交'); break}
      const gained = profile.entryIds.some(id => !beforeIds.has(id)) || profile.steps.reduce((sum,step)=>sum+step.gaps.length,0) < beforeGaps
      const newDirection = profile.steps.some(step => step.continueSearch !== false && step.gaps.length && step.nextQuery && !triedDirections.has(directionKey(step.nextQuery)))
      if (!gained && !newDirection) {profile.stopReason='本轮未增加能力或减少缺口，且没有新的搜索方向，提前交付当前集合';break}
    }
    profile.stopReason ??= profile.steps.some(step => step.gaps.length && step.continueSearch !== false) ? '达到最多三轮补充上限或发生阻塞' : profile.gaps.length ? '保留覆盖缺口；当前没有值得继续搜索的工具需求' : '当前能力需求已覆盖'
    profile.status = profile.gaps.length ? 'blocked' : 'planned'
  } catch (error) {
    const issue = failure(error)
    profile.status = 'blocked'
    try {
      snapshot = await services.snapshot(); refreshSelections(snapshot)
      if (!goals.length && task) goals = [{id: 'task', query: task, purpose: '原任务的真实检索候选，覆盖尚未评估', dependsOn: []}]
      let current = profile.searches.length > 0
      try {for (const search of profile.searches) assertSearchRecordCurrent(search.record, snapshot)} catch {current = false}
      if (!current && !task) {profile.searches = []; goals = []}
      else if (!current && goals.length) profile.searches = await searchGoals(goals, snapshot, services, queries)
      profile.steps = recoverSteps(profile, goals, lastAssessment, snapshot)
      selectEntries(profile, snapshot); rememberSelections(snapshot)
      await snapshot.assertCurrent()
    } catch (recoveryError) {
      profile.entries = []; profile.entryIds = []; profile.selectionEvidence = []
      profile.steps = profile.steps.map(step => ({...step, entryIds: [], gaps: [...step.gaps, '搜索来源校验失败，未保留 ID']}))
      profile.gaps.push('无法取得可校验的 Entry ID 集合：' + failure(recoveryError))
    }
    profile.gaps.push(issue)
  }
  try {
    products = services.catalogEntries ? await services.catalogEntries() : (await (await import('../catalog/cli-inventory.js')).loadCliEntryIndex()).entries
    if (products.some(product => profile.entries.some(entry => entry.id === product.id) && /^user-(skill|plugin|mcp):/.test(product.install?.source ?? ''))) {
      const {loadUserInventory} = await import('../inventory/user-inventory.js')
      for (const row of (await loadUserInventory()).entries) if (profile.entries.some(entry => entry.id === row.id) && /^user-(skill|plugin|mcp):/.test(row.entry.install?.source ?? '')) {
        try {artifacts.set(row.id, row.entry.type === 'dsh-plugin' ? generatedPluginArtifact(row) : row.entry.type==='mcp'?generatedMcpArtifact(row):generatedSkillArtifact(row))}
        catch (error) {profile.executionGaps.push(row.id + ': ' + failure(error))}
      }
    }
    const installation = createHarnessInstallManifest(profile, JSON.stringify(profile, null, 2) + '\n', products, undefined, artifacts)
    const installable = new Set(installation.entries.filter(isHarnessEntryInstallable).map(entry => entry.entryId))
    for (const entry of installation.entries) {
      if (!installable.has(entry.entryId)) profile.gaps.push(entry.entryId + ': 未纳入安装集合；' + entry.issues.join('；'))
      else if (entry.status === 'configure') profile.executionGaps.push(entry.entryId + ': 安装时需要配置 API 或依赖')
    }
    for (const entry of profile.entries) if (!installable.has(entry.id)) profile.selectionChanges!.push({entryId:entry.id,reason:'没有可用安装请求，未纳入交付'})
    profile.selectionEvidence = profile.selectionEvidence!.filter(pin => installable.has(pin.entryId))
    profile.entries = profile.entries.filter(entry => installable.has(entry.id))
    profile.entryIds = profile.entries.map(entry => entry.id)
    profile.steps = profile.steps.map(step => ({...step, entryIds: step.entryIds.filter(id => installable.has(id))}))
    if (snapshot) await bindDirectory(profile, snapshot, products)
    await snapshot?.assertCurrent()
    profile.status = profile.entries.length ? 'planned' : 'blocked'
    if (!profile.entries.length) profile.gaps.push('没有具备可用安装请求的 Formal Entry')
  } catch (error) {
    profile.status = 'blocked'; profile.gaps.push(failure(error))
    profile.entries = []; profile.entryIds = []; profile.selectionEvidence = []; profile.bindings = []; profile.relations = []
    profile.steps = profile.steps.map(step => ({...step, entryIds: []}))
  }
  profile.stopReason ??= profile.status === 'blocked' ? '没有可交付集合或规划异常，查看缺口记录' : '交付当前可安装集合'
  await checkpoint()
  await writeHarnessHandoff(directory)
  return profile
}

export const metaHarnessHelp = 'dsh-med metaharness：组装任务 Profile\n\n' +
  '  dsh-med metaharness plan "任务" [--out DIR]\n' +
  '  dsh-med metaharness build SEARCH_ID [SEARCH_ID...] [--out DIR]\n\n' +
  '默认目录：./metaharnesses/<自动ID>/，产物：profile.json 与逐项安装清单 install.json。\n' +
  '仅交付四个文件：profile.json、install.json、install.prompt.md、load.prompt.md。\n' +
  '安装清单保留原始 inventory 信息；宿主读取安装提示词准备环境，读取加载提示词启用后可继续处理不同任务。\n' +
  '始终输出 entryIds 集合；能力缺口和错误单列，无合法匹配时返回空数组。\n' +
  '只交付具有可用安装请求的 Formal Entry；有可安装集合即可交给 dsh-harness，任务缺口不阻止装载。\n' +
  'plan 保留已选能力，只按具体缺口改写检索词并调用 add；最多三轮，无进展且无新方向时提前结束。\n' +
  '部分相关能力可采纳并保留覆盖缺口；新项自动安装检查，通过后为 Formal。四文件交付宿主安装加载，不执行业务任务。\n'

/** 数据：新旧命令参数；算法：旧显式选项或 JSON 文件输出仍走原入口，日常用法只接 out 目录。 */
export function usesDailyHarness(args: string[]): boolean {
  if (!['plan', 'build'].includes(args[0] ?? '')) return false
  if (args.some(arg => arg.startsWith('--') && arg !== '--out')) return false
  const out = args.indexOf('--out')
  return !(out >= 0 && /\.json$/i.test(args[out + 1] ?? ''))
}
/** 数据：日常命令；算法：严格解析一个任务或多个 search ID，目录落盘后输出概述或 JSON。 */
export async function dailyHarnessCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args, positional: string[] = []
  let out: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg === '--out') {assert(out === undefined && rest[i + 1] && !rest[i + 1]!.startsWith('--'), '--out requires one directory'); out = rest[++i]!}
    else {assert(!arg.startsWith('--'), 'unknown metaharness option: ' + arg); positional.push(arg)}
  }
  assert(action === 'plan' ? positional.length === 1 : positional.length > 0, action === 'plan' ? 'plan requires one quoted task' : 'build requires search IDs')
  const profile = await createHarnessProfile({...(out !== undefined ? {out} : {}), ...(action === 'plan' ? {task: positional[0]!} : {searchIds: positional})})
  if (process.stdout.isTTY) {
    const added = new Set(profile.decisions.flatMap(row => row.addedEntryIds ?? []).filter(id => profile.entryIds.includes(id)))
    process.stdout.write('\nEntry ID 集合：\n' + JSON.stringify(profile.entryIds, null, 2) + '\n\n' +
      (profile.status === 'planned' ? 'Profile 已组装，可交给 dsh-harness 安装' : '未找到可交付的安装集合') + '：' + join(profile.directory, 'profile.json') + '\n' +
      '安装清单：' + join(profile.directory, 'install.json') + '\n' +
      '安装提示词：' + join(profile.directory, 'install.prompt.md') + '\n' +
      '加载指令：' + join(profile.directory, 'load.prompt.md') + '\n' +
      '结束原因：' + profile.stopReason + '\n' +
      '已组装：' + profile.entries.length + ' 个 Entry（复用 ' + (profile.entries.length - added.size) + ' 个，新增 ' + added.size + ' 个）；步骤：' + profile.steps.length + '；自动补齐轮数：' + profile.rounds + '\n' +
      '选用能力：' + (profile.entries.map(entry => entry.name).join('、') || '无') + '\n' +
      [...profile.gaps, ...profile.executionGaps].map(gap => '- ' + gap).join('\n') + '\n')
  } else process.stdout.write(JSON.stringify(profile, null, 2) + '\n')
  if (profile.status === 'blocked') process.exitCode = 2
}
