// LOCKED: false
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {intakeHash, readIntakeFile} from '../../core/shared/fs-lock.js'
import {formalInventoryRoot, isFormalAdmission} from '../../core/catalog/formal-inventory.js'
import {loadUserInventoryContents, userEntryId, type UserEntry} from '../../core/catalog/user-inventory.js'
import {text} from '../metaharness/manifest.js'
import {captureDoiOrArxivPaper, captureOpenPaper, captureWebOrRepoSource, isPmcid, isPublicHttpsUrl, literatureQuery, parseArxivInput, parseDoiInput, searchLiterature} from './paper2plugin/literature.js'
import type {PaperMaterial} from './paper2plugin/index.js'
import {isPaperPlugin, maxPaperRepairRounds, readPaperAdmission, repairPaperPlugin} from './paper2plugin/repair.js'
import {autoReceipt, generatedEntry} from './entry-add-auto.js'
import {checkDraft, checkTargets, checkedOutcome} from './entry-auto-admission.js'
import {checkPluginCombination} from './paper2plugin/joint.js'
import {canCorrectChecks, newChecksReview, recordGeneratedChecks} from './paper2plugin/checks-review.js'
import {componentSummary} from './component-status.js'
import {generateChecksForDraft} from './paper2plugin/checks-gen.js'
import {entryAddAcceptanceDigest, entryAddDraftView, recordBuildResult, type EntryAddDraft, entryAddDraftCommand, entryAddQueryCommand, EntryAddDraftOperationError, inspectFormalEntryAction, loadEntryAddDraft, reviseEntryAddDraft} from './entry-add-draft.js'
import {defaultAutoQuery} from './paper2plugin/paper-scope.js'
import {capturePaperInput, defaultPaperQuery, isPaperPluginDraft} from './entry-add-paper.js'
import {readEntryChecks} from '../../core/installer/engine/install-execution.js'
import {entryAddResult} from './entry-edit-cli.js'
import {parseEntryHarness} from './entry-harness.js'
import {generatedSkillArtifact} from './generated-skill-install.js'
import {generatedPluginArtifact, generatedPluginSource} from './generated-plugin-install.js'
import {installationDiagnostic} from './user-entry-install-check.js'
import {userPluginDirectory} from './user-plugin-files.js'

const help = `sagemed-cli create — 从自然语言、论文或仓库创造并准入组件

  create "需求" [--from SOURCE] [--type auto|dsh-plugin|skill|cli] [--search-papers] [--offline]
  create draft [QUERY] [--from FILE|PMC_ID|DOI|ARXIV|URL] [--type auto|dsh-plugin|skill|cli] [--paper ...]
  create review --draft ID                                     读取当前草稿和审阅摘要
  create checks --draft ID [--target ID] [--cases FILE [--repair] [--repair-rounds N]] --out FILE [--previous FILE --feedback TEXT ...]  生成独立验收 checks.mjs；带 --previous/--feedback 时按实现方争议修订
  create revise --draft ID --feedback TEXT [--target ID | --role ROLE] 按意见生成子草稿（多维草稿支持 --role 单维修订）
  create build --draft ID --accept DIGEST [--checks FILE|TARGET=FILE|ROLE=FILE] [--repair] [--repair-rounds N] [--freeze-checks]
  create history [ID]                                          查看草稿历史

--from 自动识别本地文件（PDF/JATS-XML/文本，支持 .gz）、PMCID（PMC7094941）、DOI（10.xxxx/...）、arXiv（arXiv:2501.xxxxx）、GitHub 仓库 URL 或公开 HTTPS 文档；--paper/--pmcid 保留兼容。
--type auto 按功能复用已有组件或生成 CLI、Skill 和插件。混合草稿按 --target ID 生成检查，构建时重复传 --checks ID=FILE。\n--type 支持 dsh-plugin（默认，四维运行机制或单角色工具）、skill（生成规范 SKILL.md 并支持 create checks + build 转正）与 cli（只读钉死 GitHub commit 并检测声明式 CLI 入口）。
不传参考源时：先查本地现有 Formal 目录；未命中时自动用本地配置模型结合公开文献/开源仓库检索并生成（加 --offline 仅查本地目录）。
每个组件看 components[].status。draft 待审阅，candidate 已登记待通过，formal 已通过工程验收，blocked 缺少条件或有冲突。
componentCounts 和 readyCount / totalCount 只统计组件。未交付需求看 routingPlan.pending、generation 和 outcomes。create checks 不改变组件状态。--cases 仅支持自动生成、无需外部工具的 Skill，使用已配置的 DSH 模型实跑合成任务，在本地比较预期结果。
所有类型共用重验上限。checks --cases --repair 仅修订一个 Skill，子稿须重新确认。论文 Plugin 的 build --repair 需配合 --checks FILE（支持重复 --checks role=FILE），每项最多实际重验 10 次，一轮 6 份提案均无效即停止。自动生成的检查可由独立裁判勘误，每次构建最多 2 次。--freeze-checks 锁定检查。
高级选项：--role ROLE、--replaces PKG,...、--module FILE --tests FILE、--self-checks FILE、--new-plugin、--repair-rounds N。
安装组件请用 sagemed-cli install <ENTRY_ID> [--profile NAME]；三阶段复查请用 sagemed-cli install verify <ENTRY_ID> [--checks FILE]；本地安装修复请用 sagemed-cli install repair run <ENTRY_ID>。
`

const string = {type: 'string'} as const
const many = {type: 'string', multiple: true} as const
const boolean = {type: 'boolean'} as const
const helpFlags = ['--help', '-h', '--help-all']

function emit(action: string, payload: object, exitCode = 0) {
  process.stdout.write(JSON.stringify({...payload, schemaVersion: 1, kind: 'create-' + action}, null, 2) + '\n')
  process.exitCode = exitCode
}

function uniqueOptions(tokens: ReadonlyArray<{kind: 'option'; name: string} | {kind: 'positional' | 'option-terminator'}>, repeat: string[] = []) {
  const seen = new Set<string>()
  for (const token of tokens) if (token.kind === 'option') {
    const {name} = token
    assert(!seen.has(name) || repeat.includes(name), 'duplicate --' + name)
    seen.add(name)
  }
}

function searchLimit(value?: string): number {
  assert(value === undefined || /^(?:[1-9]|1[0-9]|2[0-5])$/.test(value), '--limit must be between 1 and 25')
  return value === undefined ? 5 : Number(value)
}

/** 数据：需求或冻结文档；算法：统一 --from / --paper / --pmcid，支持 --search-papers 与本地模型兜底。 */
async function createDraft(args: string[]) {
  const {values, positionals, tokens} = parseArgs({args, allowPositionals: true, tokens: true, options: {
    draft: string, interactive: boolean, from: many, paper: many, pmcid: many, type: string, role: string, replaces: string,
    module: string, tests: string, 'self-checks': string, 'search-papers': boolean, 'search-query': string,
    limit: string, 'new-plugin': boolean, offline: boolean, json: boolean,
  }})
  uniqueOptions(tokens, ['from', 'paper', 'pmcid'])
  assert(positionals.length <= 1, 'provide one quoted component task')
  const fromList = [...(values.from ?? []), ...(values.paper ?? [])]
  const pmcids = values.pmcid ?? []
  assert(pmcids.every(isPmcid), 'provide valid PMCIDs such as PMC1234567')
  const sourcesCount = [fromList.length > 0 || pmcids.length > 0, Boolean(values['search-papers'])].filter(Boolean).length
  assert(sourcesCount <= 1, 'choose --from/--paper/--pmcid or --search-papers')
  const document = sourcesCount === 1
  assert(values.draft === undefined || /^a-[a-f0-9]{20}$/.test(values.draft), 'invalid draft ID')
  assert(fromList.length + pmcids.length <= 6, 'provide up to six material sources')
  assert(values['search-papers'] || values['search-query'] === undefined && values.limit === undefined, '--search-query and --limit require --search-papers')
  assert(!values['search-papers'] || positionals.length || values['search-query'], '--search-papers needs a task or --search-query')
  const custom = ['type', 'role', 'replaces', 'module', 'tests', 'self-checks', 'new-plugin'] as const
  assert(document || custom.every(key => values[key] === undefined || key === 'type' && values.type === 'auto' && !values.draft), 'role, type and implementation options require document input')
  assert(values.type === undefined || values.type === 'dsh-plugin' || values.type === 'skill' || values.type === 'cli' || values.type === 'auto', '--type must be auto, dsh-plugin, skill or cli')
  assert(values.type !== 'auto' || custom.every(key => key === 'type' || values[key] === undefined), '--type auto cannot combine with plugin options')
  assert(!((values.type === 'skill' || values.type === 'cli') && (values.role !== undefined || values.module !== undefined || values['new-plugin'])), '--type skill/cli cannot combine with --role, --module or --new-plugin')
  assert(values.draft ? !document && !positionals.length : document || positionals.length, 'provide a task, document inputs or --draft ID')
  assert((values.module === undefined) === (values.tests === undefined), '--module and --tests must be supplied together')
  assert(values.replaces === undefined || values.role, '--replaces requires an explicit --role')
  assert(!values['new-plugin'] || values.role && values.module === undefined, '--new-plugin requires --role and model generation')
  assert(values['self-checks'] === undefined || values.role || values.module !== undefined, '--self-checks requires a single role or supplied implementation')
  for (const field of ['from', 'paper', 'module', 'tests', 'self-checks'] as const) {
    const value = values[field]
    if (value !== undefined) assert([value].flat().every(p => p.trim()), '--' + field + ' requires a value')
  }
  if (values.role !== undefined) parseEntryHarness({role: values.role, ...(values.replaces === undefined ? {} : {replaces: values.replaces.split(',')})})
  const query = positionals[0] ?? (document ? values.type === 'auto' ? defaultAutoQuery : defaultPaperQuery : undefined)
  const queries = query === undefined ? [] : [text(query, 'component task', 1200).trim()]

  const options = new Map<string, string>()
  if (values.type === 'auto') options.set('--type', 'auto')
  if (values.draft) options.set('--draft', values.draft)
  if (values.offline) options.set('--offline', '1')
  let search: Awaited<ReturnType<typeof searchLiterature>> | undefined
  if (document) {
    const localFiles: string[] = []
    const remotePmcids: string[] = [...pmcids]
    const remoteDoisOrArxiv: string[] = []
    const remoteUrls: string[] = []
    for (const item of new Set(fromList)) {
      const trimmed = item.trim()
      if (existsSync(resolve(trimmed))) localFiles.push(trimmed)
      else if (isPmcid(trimmed)) remotePmcids.push(trimmed)
      else if (parseDoiInput(trimmed) || parseArxivInput(trimmed)) remoteDoisOrArxiv.push(trimmed)
      else if (isPublicHttpsUrl(trimmed)) remoteUrls.push(trimmed)
      else localFiles.push(trimmed)
    }
    let materials: PaperMaterial[] | undefined
    if (remotePmcids.length || remoteDoisOrArxiv.length || remoteUrls.length || values['search-papers']) {
      assert(!values.offline && process.env.DSH_MED_OFFLINE !== '1', 'offline mode requires local material files')
      materials = []
      for (const file of localFiles) materials.push(await (await import('./paper2plugin/index.js')).capturePaper(file))
      const unavailable: Array<{target: string; reason: string}> = []
      if (values['search-papers']) {
        const limit = searchLimit(values.limit)
        search = await searchLiterature(values['search-query'] ?? await literatureQuery(positionals[0]!), limit)
        const selected = search.candidates.flatMap(row => row.pmcid && row.openFullText ? [row.pmcid] : [])
        for (const pmcid of selected) {
          try {materials.push(await captureOpenPaper(pmcid)); break}
          catch (error) {unavailable.push({target: pmcid, reason: installationDiagnostic(error)})}
        }
      }
      for (const pmcid of remotePmcids) {
        try {materials.push(await captureOpenPaper(pmcid))}
        catch (error) {unavailable.push({target: pmcid, reason: installationDiagnostic(error)})}
      }
      for (const ident of remoteDoisOrArxiv) {
        try {materials.push(await captureDoiOrArxivPaper(ident))}
        catch (error) {unavailable.push({target: ident, reason: installationDiagnostic(error)})}
      }
      for (const url of remoteUrls) {
        try {materials.push(await captureWebOrRepoSource(url))}
        catch (error) {unavailable.push({target: url, reason: installationDiagnostic(error)})}
      }
      if (!materials.length || (!values['search-papers'] && unavailable.length)) {
        emit('draft', {...componentSummary([]), blockedReason: '未取得所需材料，请补充可读取的来源。', ready: false, ...(search ? {search} : {}), unavailable}, 2)
        return
      }
    } else {
      options.set('--paper', JSON.stringify(localFiles))
    }
    for (const field of ['type', 'role', 'replaces', 'module', 'tests'] as const) if (values[field] !== undefined) options.set('--' + field, values[field])
    if (values['self-checks'] !== undefined) options.set('--checks', values['self-checks'])
    const input = await capturePaperInput(options, materials)
    options.clear()
    const frozen = {...input, ...(values.type === 'auto' && !positionals.length ? {deriveFromMaterials:true} : {}), ...(values.offline || process.env.DSH_MED_OFFLINE === '1' ? {offline: true} : {}), ...(values['new-plugin'] ? {generatePlugin: true} : {}), ...(search ? {literatureQuery: search.query} : {})}
    options.set('--paper-input', JSON.stringify(frozen))
  }

  if (values.interactive) {
    const {entryAddInteraction} = await import('./entry-add-interactive.js')
    const {result, exitCode} = await entryAddInteraction(queries, options)
    emit('draft', {...result, ...(search ? {search} : {})}, exitCode === 0 && !result.ready ? 2 : exitCode)
    return
  }
  const result = await entryAddQueryCommand(queries, options, false)
  emit('draft', {...entryAddResult(result), ...(search ? {search} : {})}, result.ready ? 0 : 2)
}

function verifiedPlugin(row: UserEntry, root: string) {
  assert(isPaperPlugin(row) && isFormalAdmission(row), 'expected a checked Formal paper Plugin')
  const formal = formalInventoryRoot(root), check = row.installationCheck!
  return {entryId: row.id, entryVersion: row.version, role: row.entry.harness?.role ?? 'environment',
    source: generatedPluginSource(generatedPluginArtifact(row)), sourceDirectory: userPluginDirectory(row, formal),
    artifactPath: join(formal, 'artifacts', row.id.split('/').at(-1)!, row.version + '.json'),
    verificationReport: join(formal, check.report), verifiedBundleDirectory: check.installedPath}
}

async function verifiedPlugins(ids: string[], root: string, approved: Map<string, string> | undefined) {
  if (!ids.length) return []
  const {entries} = await loadUserInventoryContents(root)
  const plugins = []
  for (const row of entries.filter(row => ids.includes(row.id) && isPaperPlugin(row) && isFormalAdmission(row))) {
    if (!approved || approved.has(row.id) && (await readPaperAdmission(row, root))?.checksSha256 === approved.get(row.id)) plugins.push(verifiedPlugin(row, root))
  }
  return plugins
}

function repairRounds(value?: string): number {
  if (value === undefined) return maxPaperRepairRounds
  const rounds = Number(value)
  assert(/^\d+$/.test(value) && Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= maxPaperRepairRounds,
    'repair rounds must be between 1 and ' + maxPaperRepairRounds)
  return rounds
}

export async function loadBuildChecks(draft: EntryAddDraft, rawList?: string[]): Promise<Buffer | Map<string, Buffer> | undefined> {
  if (!rawList?.length) return
  const auto = autoReceipt(draft)
  if (auto) {
    const checks = new Map<string, Buffer>()
    for (const arg of rawList) {
      const eq = arg.indexOf('=')
      const target = checkedOutcome(auto, eq === -1 ? undefined : arg.slice(0, eq))
      assert(!checks.has(target.entryId!), 'duplicate target in --checks ' + target.id)
      checks.set(target.entryId!, await readEntryChecks(arg.slice(eq + 1)))
    }
    return checks
  }
  if (rawList.length === 1 && !rawList[0]!.includes('=')) return readEntryChecks(rawList[0]!)
  const entries = (draft.receipt as {entries: Array<{type: string; stable_id: string; harness?: {role: string}}>}).entries
  const checks = new Map<string, Buffer>()
  for (const item of rawList) {
    const eq = item.indexOf('=')
    assert(eq > 0 && eq < item.length - 1, 'multiple --checks entries must use ROLE=FILE format')
    const role = item.slice(0, eq).trim()
    const selected = entries.filter(e => e.type === 'dsh-plugin' && (e.harness?.role ?? 'environment') === role)
    assert(selected.length === 1, 'unknown or ambiguous check role ' + role)
    const id = userEntryId('dsh-plugin', selected[0]!.stable_id)
    assert(!checks.has(id), 'duplicate role in --checks: ' + role)
    checks.set(id, await readEntryChecks(item.slice(eq + 1).trim()))
  }
  return checks
}

/** 数据：审阅摘要和独立检查；算法：采纳普通与论文草稿并执行准入，可选自动修复失败的论文插件；多维草稿按角色绑定检查并单列进度。 */
async function createBuild(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {
    draft: string, accept: string, checks: many, repair: boolean, 'freeze-checks': boolean, 'repair-rounds': string, json: boolean,
  }})
  uniqueOptions(tokens, ['checks'])
  assert(values.draft && values.accept && /^[a-f0-9]{64}$/.test(values.accept), 'build requires --draft ID and --accept DIGEST')
  const rounds = values.repair || values['repair-rounds'] !== undefined ? repairRounds(values['repair-rounds']) : 0
  const draft = await loadEntryAddDraft(values.draft)
  const receipt = draft.receipt as {reuseEntryIds?: string[]} | undefined
  const auto = autoReceipt(draft)
  const pluginIds = auto?.outcomes.filter(o => o.outcome === 'generated' && generatedEntry(auto, o).type === 'dsh-plugin').map(o => o.entryId!)
  const paper = auto ? Boolean(pluginIds?.length) : isPaperPluginDraft(draft)
  assert(!values.checks?.length || draft.status === 'produced' && !receipt?.reuseEntryIds?.length,
    '--checks applies when accepting produced Entries for admission')
  assert(!rounds || !paper || values.checks?.length, 'build repair requires a produced paper Plugin and --checks FILE')
  const checks = await loadBuildChecks(draft, values.checks)
  if (auto && paper && rounds) assert(checks instanceof Map && pluginIds?.some(id => checks.has(id)), 'repair requires a Plugin check')
  const correctable = new Set<string>()
  const generated = paper && rounds && Buffer.isBuffer(checks) && await canCorrectChecks(values.accept, values.checks![0]!, intakeHash(checks), Boolean(values['freeze-checks']))
  if (paper && rounds && auto && checks instanceof Map) {
    for (const arg of values.checks!) {
      const eq = arg.indexOf('=')
      const target = checkedOutcome(auto, eq === -1 ? undefined : arg.slice(0, eq))
      const id = target.entryId!
      if (pluginIds?.includes(id) && await canCorrectChecks(values.accept + '/' + target.id, arg.slice(eq + 1), intakeHash(checks.get(id)!), Boolean(values['freeze-checks']))) {
        correctable.add(id)
      }
    }
  }
  const review = generated || correctable.size ? newChecksReview() : undefined
  const options = new Map([['--draft', draft.draftId], ['--confirm', values.accept]])
  const result = await entryAddQueryCommand([], options, true, checks, rounds)
  const local = result.draft.localInventory, ids = local?.status === 'added' && 'entryIds' in local ? local.entryIds : []
  const root = result.inventoryRoot, formalRoot = formalInventoryRoot(root)
  const approved = checks && new Map<string, string>()
  if (auto && approved && local && 'targets' in local) {
    for (const target of local.targets) if (target.available && target.entryId && target.checksSha256) approved.set(target.entryId, target.checksSha256)
  }
  if (checks) for (const id of ids) {
    const slice = Buffer.isBuffer(checks) ? checks : checks.get(id)
    if (slice) approved!.set(id, intakeHash(slice))
  }
  let entryIds = ids, plugins = await verifiedPlugins(ids, root, approved)
  const repairs: Awaited<ReturnType<typeof repairPaperPlugin>>[] = []
  const interruptedRepairs: Array<{entryId: string; reason: string}> = []
  if (paper && rounds && plugins.length !== ids.length) {
    for (const id of ids.filter(id => !plugins.some(plugin => plugin.entryId === id))) {
      if (!approved?.has(id) || pluginIds && !pluginIds.includes(id)) continue
      try {
        const repair = await repairPaperPlugin(id, root, rounds, approved.get(id), auto && !correctable.has(id) ? undefined : review)
        repairs.push(repair)
        if (repair.status === 'formal' && repair.checksSha256) approved.set(repair.entryId, repair.checksSha256)
      }
      catch (error) {interruptedRepairs.push({entryId: id, reason: installationDiagnostic(error)})}
    }
    entryIds = ids.map(id => repairs.find(repair => repair.initialEntryId === id)?.entryId ?? id)
    plugins = await verifiedPlugins(entryIds, root, approved)
  }
  const inventoryRows = entryIds.length ? (await loadUserInventoryContents(root)).entries : []
  if (auto && local && 'targets' in local) for (const target of local.targets) {
    const repair = repairs.find(r => r.initialEntryId === target.entryId)
    if (!repair) continue
    const row = inventoryRows.find(r => r.id === repair.entryId)
    target.available = plugins.some(p => p.entryId === repair.entryId)
    target.verification = {source:'installation', actualRechecks:repair.actualRechecks,
      failures:[...target.verification?.failures ?? [], ...repair.rounds.flatMap(r =>
        r.check && r.check.status !== 'passed' ? [r.check.reason.slice(0,500)] : [])]}
    if (row) {target.entryId = row.id; target.entryVersion = row.version}
    if (repair.checksSha256) target.checksSha256 = repair.checksSha256
    if (target.available) delete target.reason
    else if (repair.reason) target.reason = repair.reason
  }
  const nonPluginFormalIds = entryIds.filter(id => {
    if (plugins.some(p => p.entryId === id)) return false
    if (auto) return Boolean(local && 'targets' in local && local.targets.some(t => t.entryId === id && t.available) && !pluginIds?.includes(id))
    const localRow = inventoryRows.find(row => row.id === id)
    if (localRow) return !paper && (localRow.entry.trust === 'formal' || isFormalAdmission(localRow))
    return Boolean(local && 'reusedEntryIds' in local && Array.isArray(local.reusedEntryIds) && local.reusedEntryIds.includes(id))
  })
  const formalEntryIds = [...plugins.map(p => p.entryId), ...nonPluginFormalIds]
  const skills = auto ? inventoryRows.filter(r => r.entry.type === 'skill' && formalEntryIds.includes(r.id) &&
    auto.outcomes.some(o => o.outcome === 'generated' && o.entryId === r.id)).map(generatedSkillArtifact) : []
  const bindings = auto?.outcomes.flatMap(o => o.entryId && formalEntryIds.includes(o.entryId) ?
    o.bindings?.map(b => ({...b, owner: o.entryId!})) ?? [] : []) ?? []
  const jointCheck = await checkPluginCombination(plugins.map(p => generatedPluginArtifact(inventoryRows.find(r => r.id === p.entryId)!)), skills, bindings)
  // Keep joint evidence scoped to participants. componentProgress projects
  // dependency failures using the final IDs for both build and later reviews.
  const finalView = result.completed ? await recordBuildResult(result.draft, {entryIds, formalEntryIds, jointCheck, totalCount:result.totalCount}) : result
  const {ready} = finalView
  const checksDisputes = repairs.filter(repair => repair.status !== 'formal' && Boolean(repair.checksDefect))
    .map(repair => ({entryId: repair.initialEntryId, defect: repair.checksDefect!}))
  const disputeActions = checksDisputes.length ? [{
    action: 'regenerate-checks',
    args: ['create', 'checks', '--draft', draft.draftId, '--out', 'CHECKS_V2.mjs', '--previous', 'CURRENT_CHECKS.mjs', ...checksDisputes.flatMap(item => ['--feedback', item.defect])],
    description: '审阅争议后重新生成独立检查，再用新文件执行 create build --checks ... --repair。',
  }] : []
  emit('build', {...entryAddResult(finalView), entryIds, jointCheck, formalInventoryRoot: formalRoot, plugins,
    ...(paper && ready ? {nextActions: entryIds.map(inspectFormalEntryAction), next: '准入已通过。使用本次返回的 Formal Entry ID 接入 Harness。'} : disputeActions.length ? {nextActions: [...disputeActions, ...finalView.nextActions]} : {}),
    ...(rounds ? {repairs, interruptedRepairs, checksDisputes, checksCorrections: review?.used ?? 0, checksFrozen: !review} : {})}, ready ? 0 : 2)
}

async function createChecks(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {draft: string, out: string, repair: boolean, 'repair-rounds':string, target: string, cases: string, previous: string, feedback: many, json: boolean}})
  uniqueOptions(tokens, ['feedback'])
  assert(values.draft && values.out?.trim(), 'create checks requires --draft ID --out FILE')
  assert(!values.feedback?.length || values.previous, '--feedback requires --previous FILE (the disputed checks module)')
  assert(!values.previous || values.feedback?.length, '--previous requires at least one --feedback describing the disputed check defect')
  const rounds = values.repair || values['repair-rounds'] !== undefined ? repairRounds(values['repair-rounds']) : 0
  assert(!rounds || values.cases, 'checks repair requires --cases FILE')
  let draft = await loadEntryAddDraft(values.draft)
  const revision = values.previous ? {
    previous: (await readIntakeFile(resolve(values.previous), false, 2 * 1024 * 1024))!.toString('utf8'),
    feedback: values.feedback!.map(item => text(item, 'checks feedback', 4000)),
  } : undefined
  const auto = autoReceipt(draft)
  assert(auto || !values.target, '--target checks requires an auto draft')
  assert(values.cases === undefined || (auto && values.cases.trim() && !revision), '--cases requires an auto draft and a synthetic cases file without --previous')
  if (auto) {
    let targets = values.target || checkTargets(auto).length === 1 ? [checkedOutcome(auto, values.target)]
      : checkTargets(auto).map(t => checkedOutcome(auto, t.id))
    assert(targets.length > 0, 'reuse and CLI targets do not require independent checks')
    assert(targets.length === 1 || !revision, 'choose one --target when revising checks')
    if (values.cases) {
      const input = resolve(values.cases)
      assert(targets.every(t => resolve(targets.length > 1 ? join(values.out!, t.id + '.mjs') : values.out!) !== input),
        'checks output must differ from --cases')
    }
    assert(!rounds || targets.length === 1, 'select a single --target for Skill repair')
    const fixed = rounds ? await (await import('./paper2plugin/skill-recheck.js')).recheckSkill(draft, targets[0]!, resolve(values.cases!), rounds) : undefined
    if (fixed) {draft = fixed.draft; targets = [fixed.target]}
    if (fixed && !fixed.taskCheck) {
      const {components, review} = entryAddDraftView(draft)
      emit('checks', {...componentSummary(components), review, draftId:draft.draftId, repair:fixed.repair, generated:[], buildArgs:[],
        next:fixed.repair.retryable ? '限流重试已停止。稍后用当前 draftId 和原 --cases 恢复检查，保留剩余重验额度。'
          : '任务中断。请先核对中断原因和已执行的操作，再决定是否恢复。'}, 2)
      return
    }
    const taskCheck = fixed?.taskCheck ?? (values.cases ? await (await import('./paper2plugin/skill-cases.js')).runSkillCases(draft, targets, resolve(values.cases)) : undefined)
    const revisionInfo = fixed ? {draftId:draft.draftId, review:entryAddDraftView(draft).review, repair:fixed.repair} : {}
    if (taskCheck && !taskCheck.passed) {
      const {components, nextActions} = entryAddDraftView(draft)
      const review = fixed?.repair.history.at(-1)?.review
      emit('checks', {...componentSummary(components), draftId:draft.draftId, ...revisionInfo, taskCheck, generated:[], buildArgs:[],
        nextActions:nextActions.filter(a => a.action === 'revise'),
        next:review?.cause === 'unclear' ? '现有证据不足，请查看 repair.history 中最后一次 review.reason，补充依据后再修订。'
          : '按 taskCheck.differences 对照原文和合成输入。修订后用相同的 --cases 重新核对。'}, 2)
      return
    }
    const generated = []
    for (const target of targets) {
      const file = targets.length > 1 ? join(values.out!, target.id + '.mjs') : values.out!
      const g = await generateChecksForDraft(checkDraft(draft, target), file, revision)
      await recordGeneratedChecks(entryAddAcceptanceDigest(draft) + '/' + target.id, g.out, g.sha256)
      generated.push({...g, target: target.id, entryId: target.entryId})
    }
    emit('checks', {...componentSummary(entryAddDraftView(draft).components), draftId:draft.draftId, ...(taskCheck ? {taskCheck} : {}), ...(generated.length === 1 ? generated[0] : {}), generated, ...revisionInfo,
      buildArgs: generated.flatMap(g => ['--checks', g.target + '=' + g.out])})
    return
  }
  const generated = await generateChecksForDraft(draft, values.out!.trim(), revision)
  if (isPaperPluginDraft(draft)) await recordGeneratedChecks(entryAddAcceptanceDigest(draft), generated.out, generated.sha256)
  emit('checks', {...componentSummary(entryAddDraftView(draft).components), ...generated}, 0)
}

export async function createCommand(args: string[]) {
  const [action, ...rest] = args
  if (!action || helpFlags.includes(action) && !rest.length || rest.length === 1 && helpFlags.includes(rest[0]!)) {
    process.stdout.write(help)
    return
  }
  try {
    if (action === 'draft') return await createDraft(rest)
    if (action === 'build') return await createBuild(rest)
    if (action === 'checks') return await createChecks(rest)
    if (action === 'history') return (await import('./entry-add-history.js')).entryAddHistoryCommand(rest)
    assert(action !== 'check', 'use sagemed-cli install verify ENTRY_ID [--checks FILE]')
    assert(action !== 'install', 'use sagemed-cli install <ENTRY_ID> --profile NAME')
    assert(action !== 'search', 'use sagemed-cli search QUERY for components, or create "QUERY" --search-papers for literature')
    assert(action !== 'repair', 'use create build --draft ID --accept DIGEST --checks FILE --repair, or create revise')
    if (action !== 'review' && action !== 'revise') {
      return await createDraft(args)
    }
    const {values, tokens} = parseArgs({args: rest, tokens: true, options: {draft: string, json: boolean, ...(action === 'revise' ? {feedback: string, role: string, target: string} : {})}})
    uniqueOptions(tokens)
    assert(values.draft, action + ' requires --draft ID')
    if (action === 'review') return emit('review', await entryAddDraftCommand([], new Map([['--draft', values.draft]]), false))
    assert(typeof values.feedback === 'string' && values.feedback, 'revise requires --feedback TEXT')
    const reviseRole = typeof values.role === 'string' ? values.role : undefined
    emit('revise', await reviseEntryAddDraft(values.draft, values.feedback, reviseRole, typeof values.target === 'string' ? values.target : undefined), 2)
  } catch (error) {
    if (!(error instanceof EntryAddDraftOperationError)) throw error
    const saved = await entryAddDraftCommand([], new Map([['--draft', error.draftId]]), false)
    emit(action, {...entryAddResult(saved), error: {message: error.message}}, 1)
  }
}
