// LOCKED: false
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {intakeHash, readIntakeFile} from '../../core/shared/fs-lock.js'
import {formalInventoryRoot, isFormalAdmission} from '../../core/catalog/formal-inventory.js'
import {loadUserInventoryContents, userEntryId, type UserEntry} from '../../core/catalog/user-inventory.js'
import {text} from '../metaharness/manifest.js'
import {providerAction} from '../metaharness/batch-quota.js'
import {captureDoiOrArxivPaper, captureOpenPaper, captureWebOrRepoSource, isPmcid, isPublicHttpsUrl, literatureQuery, parseArxivInput, parseDoiInput, searchLiterature} from './paper2plugin/literature.js'
import type {PaperMaterial} from './paper2plugin/index.js'
import type {SkillRecheckContinuation} from './paper2plugin/skill-recheck.js'
import {isPaperPlugin, maxPaperRepairRounds, readPaperAdmission, repairPaperPlugin} from './paper2plugin/repair.js'
import {autoReceipt, generatedEntry} from './entry-add-auto.js'
import {admissionScope, checkDraft, checkTargets, checkedOutcome, pythonTargets} from './entry-auto-admission.js'
import {checkPluginCombination,withJointProfile} from './paper2plugin/joint.js'
import {canCorrectChecks, newChecksReview, prepareGeneratedChecks} from './paper2plugin/checks-review.js'
import {componentSummary, creationEndpoint} from './component-status.js'
import {generateChecksForDraft, InvalidGeneratedChecks} from './paper2plugin/checks-gen.js'
import {maxCheckSourceBytes} from './paper2plugin/check-preparation.js'
import {assertShareablePaperSources, entryAddAcceptanceDigest, entryAddDraftView, recordBuildResult, type EntryAddDraft, entryAddDraftCommand, entryAddQueryCommand, EntryAddDraftOperationError, inspectFormalEntryAction, loadEntryAddDraft, reviseEntryAddDraft} from './entry-add-draft.js'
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
  create review --draft ID [--graph]                            读取草稿和审阅摘要，--graph 复核构建后的图谱快照
  create checks --draft ID [--target ID] [--cases FILE [--paper-cases [--keep-inputs]] [--from ORIGINAL --rule-ranges JSON] [--repair] [--repair-rounds N]] --out FILE [--previous FILE --feedback TEXT ...]  Skill 和插件生成 .mjs 检查脚本，Python 函数和方法生成 .json 用例
--paper-cases --repair --keep-inputs 固定当前草稿的正常和边界输入。缺少必要输入时先报告缺口，保留实跑额度。
--from 与 --rule-ranges 同时提供。首次 --paper-cases --repair 可补读同一原件中已审阅的段落。重验或复算含补读段落的用例时，请再传原件和原范围文件。普通重验不能换材料。旧用例尚未补读时，--cases FILE --repair 可用同一原文的扩展范围独立核对原判据，记录 caseAudit.reviewSource。原输入、字段、预期和文件均保留。
  create revise --draft ID --feedback TEXT [--target ID [--review-requirements] | --role ROLE [--expand]] [--from ORIGINAL --rule-ranges JSON] 按意见生成子草稿。auto 可复核已有原文或补读同一原件修订功能，再沿用原选型与生成；多维机制用 --role 重审指定角色。加 --expand 只补查独立动作。
  create build --draft ID (--accept DIGEST | --resume) [--checks FILE|TARGET=FILE|ROLE=FILE] [--repair] [--repair-rounds N] [--freeze-checks] [--verify-reuse] [--defer-unchecked [--target ID] [--python-cases]]
  create revise --draft ID --target ID --feedback TEXT --module FILE --tests FILE  用本地实现和自测修订独立插件，保留原计划和材料，不请求生成模型
  create revise --draft ID --target ID --feedback TEXT --refresh-source  核对原提交的 Python 源码、导入根和 JSON 参数格式，保留原入口与文件，只生成供审阅的子稿
  create revise --draft ID --target ID --feedback TEXT --omit-unused-imports  核对 Python 本地导入错误，只在新适配器中略去缺失且未引用的名称
  create revise --draft ID --target ID --feedback TEXT --dataset-inputs REF=ARG,ARG  复核单文件计算函数，将误列为安装条件的数据集绑定到必填参数，另存草稿
  create history [ID]                                          查看草稿历史

--defer-unchecked --target ID 仅验收指定新组件、依赖和绑定的工具。其他组件保留在计划中。--resume 沿用上次范围。
--resume 核对已确认的草稿及原检查，重新验收组件和组合。首次构建或变更验收文件时仍需 --accept。
自动生成和修订方案、正文、插件与检查时，使用配置的具名 DSH Profile。CLI 校验提案并按原验收条件复验。
生成的 Python CLI 使用 --repair 时，新依赖组合由 DSH 从 DSH_MED_PYTHON_WHEEL_STORE 的已审阅锁中选择。DSH 不可用时保留原配置。显式设置 DSH_MED_PYTHON_WHEEL_FETCH=recorded 可按 wheel-sources.json 补齐固定文件，pypi 仅查 PyPI。离线模式不下载。
有论文组件的构建会返回 installation.file。每份快照记录本轮通过的新建入口与安装配置，供核对和复验。
Python 函数和方法使用 --checks FILE.json 验收固定输入输出，同版本复验自动重放。重新出题请另存新文件。
启动或调用缺少服务配置时，核对源码后可用 DSH_MED_PYTHON_GRANTS 指定本机授权文件的绝对路径。按入口 ID 和版本列出变量名，值只放在本机环境。
--from 自动识别本地文件（PDF/JATS-XML/文本，支持 .gz）、PMCID（PMC7094941）、DOI（10.xxxx/...）、arXiv（arXiv:2501.xxxxx）、GitHub 仓库 URL 或公开 HTTPS 文档；--paper/--pmcid 保留兼容。
--type auto 按功能复用已有组件或生成 CLI、Skill 和插件。混合草稿按 --target ID 生成检查，构建时重复传 --checks ID=FILE。\n--type 支持 dsh-plugin（默认，四维运行机制或单角色工具）、skill（生成规范 SKILL.md 并支持 create checks + build 转正）与 cli（只读钉死 GitHub commit 并检测声明式 CLI 入口）。
不传参考源时：先查本地现有 Formal 目录；未命中时自动用本地配置模型结合公开文献/开源仓库检索并生成（加 --offline 仅查本地目录）。
本轮结果看 endpoint。E01 未产出组件，E02 全部候选，E03 部分交付，E04 完整交付。待审阅或等待首次验收时为 null。
组件只有两种状态。candidate 待审阅或尚未通过验收，formal 已通过工程验收。查看 components[].reason 和 nextActions，按原因补齐条件、重验或修订。
componentCounts 和 readyCount / totalCount 只统计组件。未交付需求看 routingPlan.pending、generation 和 outcomes。create checks 不改变组件状态。--cases 仅支持自动生成、无需外部工具的 Skill，由 DSH 执行固定输入，CLI 在本地核对预期结果。
所有类型共用重验上限。checks --cases --repair 仅修订一个 Skill，子稿须重新确认。首次修复论文 Plugin 的 build --repair 需配合 --checks FILE（支持重复 --checks role=FILE），每项最多实际重验 10 次，一轮 6 份提案均无效即停止。插件检查脚本可用 --previous 与 --feedback 修订。独立裁判每次构建最多勘误 2 次。--freeze-checks 锁定检查。
Python 函数或方法用 create checks --draft ID [--target ID] --out FILE.json 生成两条固定用例。--defer-unchecked --python-cases 同时暂缓缺少用例的 Python 函数和方法。
--paper-cases 按论文功能和两条输入生成新的 --cases 文件。加 --previous 旧用例 --feedback 复核原因 --repair 时，由 DSH 独立复算，保留原件。--defer-unchecked 仅用于 auto 构建，未提供检查的 Skill 或插件暂缓登记。
高级选项：--role ROLE、--replaces PKG,...、--module FILE --tests FILE、--self-checks FILE、--new-plugin、--repair-rounds N。
安装组件请用 sagemed-cli install <ENTRY_ID> [--profile NAME]；三阶段复查请用 sagemed-cli install verify <ENTRY_ID> [--checks FILE]；本地安装修复请用 sagemed-cli install repair run <ENTRY_ID>。
`

const string = {type: 'string'} as const
const many = {type: 'string', multiple: true} as const
const boolean = {type: 'boolean'} as const
const helpFlags = ['--help', '-h', '--help-all']

function emit(action: string, payload: object, exitCode = 0) {
  const paper=(payload as {draft?:EntryAddDraft}).draft?.paper
  if(paper)assertShareablePaperSources(paper)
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
        try {materials.push(await captureWebOrRepoSource(url,undefined,{query:positionals[0] ?? '',auto:values.type==='auto'}))}
        catch (error) {unavailable.push({target: url, reason: installationDiagnostic(error)})}
      }
      if (!materials.length || (!values['search-papers'] && unavailable.length)) {
        const summary = componentSummary([])
        emit('draft', {...summary, endpoint:creationEndpoint({...summary, ready:false, admissionStopped:false}), blockedReason: '未取得所需材料，请补充可读取的来源。', ready: false, ...(search ? {search} : {}), unavailable}, 2)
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

function buildCheckTarget(auto:NonNullable<ReturnType<typeof autoReceipt>>,selector:string|undefined) {
  const eligible=new Set(pythonTargets(auto).map(item=>item.id))
  const candidates=auto.outcomes.filter(o=>eligible.has(o.id))
  if (selector) return candidates.find(o=>o.id===selector) ?? checkedOutcome(auto,selector)
  if (candidates.length===1 && !checkTargets(auto).length) return candidates[0]!
  return checkedOutcome(auto,selector)
}

export async function loadBuildChecks(draft: EntryAddDraft, rawList?: string[]): Promise<Buffer | Map<string, Buffer> | undefined> {
  if (!rawList?.length) return
  const auto = autoReceipt(draft)
  if (auto) {
    const checks = new Map<string, Buffer>()
    for (const arg of rawList) {
      const eq = arg.indexOf('=')
      const target=buildCheckTarget(auto,eq===-1?undefined:arg.slice(0,eq))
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
    draft: string, accept: string, target:string, resume:boolean, checks: many, repair: boolean, 'freeze-checks': boolean, 'verify-reuse': boolean, 'defer-unchecked': boolean, 'python-cases':boolean, 'repair-rounds': string, json: boolean,
  }})
  uniqueOptions(tokens, ['checks'])
  assert(values.draft && (values.resume ? values.accept===undefined && !values.checks?.length && !values['defer-unchecked']
    : values.accept && /^[a-f0-9]{64}$/.test(values.accept)), 'build requires --draft ID and --accept DIGEST or --resume without changes')
  assert(!values['verify-reuse'] || process.env.DSH_MED_OFFLINE !== '1', '--verify-reuse cannot override DSH_MED_OFFLINE')
  const rounds = values.repair || values['repair-rounds'] !== undefined ? repairRounds(values['repair-rounds']) : 0
  const draft = await loadEntryAddDraft(values.draft)
  if (values.resume) {
    assert(draft.additionApprovedDigest===entryAddAcceptanceDigest(draft) && draft.lastBuild,
      'resume requires a previously approved and built draft with unchanged contents')
    values.accept=draft.additionApprovedDigest
  }
  assert(values.accept)
  const receipt = draft.receipt as {reuseEntryIds?: string[]} | undefined
  const auto = autoReceipt(draft)
  const pluginIds = auto?.outcomes.filter(o => o.outcome === 'generated' && generatedEntry(auto, o).type === 'dsh-plugin').map(o => o.entryId!)
  const defer = values['defer-unchecked']
  assert(!defer || auto, '--defer-unchecked requires an auto draft')
  assert(values.target===undefined || defer && auto,'--target requires --defer-unchecked on a routed draft')
  const selected=values.resume ? draft.admissionTarget : values.target
  const scope=selected===undefined ? undefined : admissionScope(auto!,selected)
  const paper = auto ? Boolean(pluginIds?.length) : isPaperPluginDraft(draft)
  assert(!values.checks?.length || draft.status === 'produced' && !receipt?.reuseEntryIds?.length,
    '--checks applies when accepting produced Entries for admission')
  assert(defer || !rounds || !paper || values.checks?.length || auto && values.resume, 'build repair requires a produced paper Plugin and --checks FILE')
  const checks = await loadBuildChecks(draft, values.checks)
  if (checks) {
    if (scope) assert(checks instanceof Map && [...checks.keys()].every(id=>
      auto!.outcomes.some(o=>o.entryId===id && scope.has(o.id))),'--checks outside the selected target and its dependencies')
    const {parsePythonCases}=await import('./python-checks.js')
    const {parseUnambiguousJson}=await import('../metaharness/manifest.js')
    for (const [id,bytes] of Buffer.isBuffer(checks) ? [[entryAddDraftView(draft).components[0]?.entryId,checks] as const] : checks) {
      if (id?.startsWith('cli:')) parsePythonCases(parseUnambiguousJson(bytes.toString('utf8')))
    }
  }
  if (!defer && !values.resume && auto && paper && rounds) assert(checks instanceof Map && pluginIds?.some(id => checks.has(id)), 'repair requires a Plugin check')
  const correctable = new Set<string>()
  const generated = paper && rounds && Buffer.isBuffer(checks) && await canCorrectChecks(values.accept, values.checks![0]!, intakeHash(checks), Boolean(values['freeze-checks']))
  if (paper && rounds && auto && checks instanceof Map) {
    for (const arg of values.checks!) {
      const eq = arg.indexOf('=')
      const target=buildCheckTarget(auto,eq===-1?undefined:arg.slice(0,eq))
      const id = target.entryId!
      if (pluginIds?.includes(id) && await canCorrectChecks(values.accept + '/' + target.id, arg.slice(eq + 1), intakeHash(checks.get(id)!), Boolean(values['freeze-checks']))) {
        correctable.add(id)
      }
    }
  }
  const checksFrozen = !generated && !correctable.size
  const options = new Map([['--draft', draft.draftId], ['--confirm', values.accept]])
  assert(!values['python-cases'] || defer,'--python-cases requires --defer-unchecked on an auto build')
  if (values['verify-reuse']) {
    assert(auto?.outcomes.some(o=>o.outcome==='reuse'),'--verify-reuse requires a plan with reused components')
    options.set('--verify-reuse','true')
  }
  if (defer) options.set('--defer-unchecked','true')
  if (values.target!==undefined) options.set('--target',values.target)
  if (values['python-cases']) options.set('--python-cases','true')
  if (values.resume) options.set('--resume','true')
  const requiredBindings=auto?.outcomes.filter(o=>!scope || scope.has(o.id)).flatMap(o=>o.bindings ?? []) ?? []
  const priorFormal=values.resume || draft.additionApprovedDigest===values.accept ? draft.lastBuild?.formalEntryIds : undefined
  // --resume forbids new check paths. Registration reloads and verifies the
  // deferred bytes. Pass their original digests to the same repair gate.
  const resumed=values.resume && auto && rounds ? (draft.deferredChecks??[]).filter(c=>pluginIds?.includes(c.entryId)) : []
  return withJointProfile(requiredBindings,draft.paper?.offline===true && !values['verify-reuse'],async joint=>{
    const result = await entryAddQueryCommand([], options, true, checks, rounds, joint)
    const local = result.draft.localInventory, ids = local?.status === 'added' && 'entryIds' in local ? local.entryIds : []
    const root = result.inventoryRoot, formalRoot = formalInventoryRoot(root)
    const approved = checks || resumed.length ? new Map(resumed.map(c=>[c.entryId,c.sha256])) : undefined
    if (auto && approved && local && 'targets' in local) {
      for (const target of local.targets) if (target.available && target.entryId && target.checksSha256) approved.set(target.entryId, target.checksSha256)
    }
    if (checks) for (const id of ids) {
      const slice = Buffer.isBuffer(checks) ? checks : checks.get(id)
      if (slice) approved!.set(id, intakeHash(slice))
    }
    const waiting = new Set(result.components.filter(c => c.missingResources?.length).map(c => c.entryId))
    const eligible = (list: string[]) => list.filter(id => !waiting.has(id))
    let entryIds = ids, plugins = await verifiedPlugins(eligible(ids), root, approved)
    const repairs: Awaited<ReturnType<typeof repairPaperPlugin>>[] = []
    const interruptedRepairs: Array<{entryId: string; reason: string}> = []
    if (paper && rounds && plugins.length !== ids.length) {
      for (const id of eligible(ids).filter(id => !plugins.some(plugin => plugin.entryId === id))) {
        if (!approved?.has(id) || pluginIds && !pluginIds.includes(id)) continue
        try {
          const target=auto?.outcomes.find(o=>o.entryId===id)?.id
          const previous=values.resume && local && 'targets' in local ? local.targets.find(t=>t.id===target) : undefined
          // Approval freezes the script, not the independent referee's
          // ability to diagnose a defect. Only generated, eligible checks
          // may be automatically corrected. Each target owns its budget.
          const review=newChecksReview(auto?correctable.has(id):Boolean(generated))
          const repair = await repairPaperPlugin(id, root, rounds, approved.get(id), review, priorFormal,previous)
          repairs.push(repair)
          if (repair.status === 'formal' && repair.checksSha256) approved.set(repair.entryId, repair.checksSha256)
        }
        catch (error) {interruptedRepairs.push({entryId: id, reason: installationDiagnostic(error)})}
      }
      entryIds = ids.map(id => repairs.find(repair => repair.initialEntryId === id)?.entryId ?? id)
      plugins = await verifiedPlugins(eligible(entryIds), root, approved)
    }
    const inventoryRows = entryIds.length ? (await loadUserInventoryContents(root)).entries : []
    if (auto && local && 'targets' in local) for (const target of local.targets) {
      const repair = repairs.find(r => r.initialEntryId === target.entryId)
      if (!repair) continue
      const row = inventoryRows.find(r => r.id === repair.entryId)
      if(target.pluginReplay && !repair.continuedFrom && !repair.ready) {
        if (repair.reason)target.reason=repair.reason
        continue
      }
      delete target.pluginReplay
      target.available = plugins.some(p => p.entryId === repair.entryId)
      target.verification = {source:'installation', actualRechecks:(repair.continuedFrom?.used??0)+repair.actualRechecks,
        repairReportSha256:intakeHash(JSON.stringify(repair,null,2)+'\n'),
        failures:[...target.verification?.failures ?? [], ...repair.rounds.flatMap(r =>
          r.check && r.check.status !== 'passed' ? [r.check.reason.slice(0,500)] : [])]}
      if (row) {target.entryId = row.id; target.entryVersion = row.version}
      if (repair.checksSha256) target.checksSha256 = repair.checksSha256
      if (target.available) delete target.reason
      else if (repair.reason) target.reason = repair.reason
    }
    const nonPluginFormalIds = entryIds.filter(id => {
      if (waiting.has(id) || plugins.some(p => p.entryId === id)) return false
      if (auto) return Boolean(local && 'targets' in local && local.targets.some(t => t.entryId === id && t.available) && !pluginIds?.includes(id))
      const localRow = inventoryRows.find(row => row.id === id)
      if (localRow && local && 'installationChecks' in local && local.installationChecks?.some(r=>r.entryId===id && r.check.status!=='passed')) return false
      if (localRow && localRow.stableId.startsWith('paper-python:') && local && 'verificationError' in local && local.verificationError) return false
      if (localRow) return !paper && (localRow.entry.trust === 'formal' || isFormalAdmission(localRow))
      return Boolean(local && 'reusedEntryIds' in local && Array.isArray(local.reusedEntryIds) && local.reusedEntryIds.includes(id))
    })
    const formalEntryIds = [...plugins.map(p => p.entryId), ...nonPluginFormalIds]
    const skills = auto ? inventoryRows.filter(r => r.entry.type === 'skill' && formalEntryIds.includes(r.id) &&
      auto.outcomes.some(o => o.outcome === 'generated' && o.entryId === r.id)).map(generatedSkillArtifact) : []
    const bindings = auto?.outcomes.flatMap(o => o.entryId && formalEntryIds.includes(o.entryId) ?
      o.bindings?.map(b => ({...b, owner: o.entryId!})) ?? [] : []) ?? []
    const jointCheck = await checkPluginCombination(plugins.map(p => generatedPluginArtifact(inventoryRows.find(r => r.id === p.entryId)!)), skills, bindings, joint)
    // Keep joint evidence scoped to participants. componentProgress projects
    // dependency failures using the final IDs for both build and later reviews.
    const finalView = result.completed ? await recordBuildResult(result.draft, {entryIds, formalEntryIds, jointCheck, totalCount:result.totalCount}) : result
    const {ready} = finalView
    const checksDisputes = repairs.filter(repair => repair.status !== 'formal' && Boolean(repair.checksDefect))
      .map(repair => ({entryId: repair.initialEntryId, defect: repair.checksDefect!}))
    // An auto draft has one file per target. Standalone roles share one script.
    const disputeGroups = auto ? checksDisputes.map(({entryId,defect}) => ({
      target:auto.outcomes.find(o => o.entryId === entryId)?.id, defects:[defect],
    })) : checksDisputes.length ? [{target:undefined, defects:checksDisputes.map(d => d.defect)}] : []
    const disputeActions = disputeGroups.map(({target,defects}) => {
      return {action:'regenerate-checks',
        args:['create','checks','--draft',draft.draftId, ...(target ? ['--target',target] : []),
          '--out', (target ?? 'CHECKS') + '_V2.mjs', '--previous','CURRENT_CHECKS.mjs',
          ...defects.flatMap(defect => ['--feedback',defect])],
        description:'核对该项争议并指定原检查文件，审阅新检查后再执行 create build --checks ... --repair。'}
    })
    // Keep a projection failure separate from already recorded installation evidence.
    const graph = draft.paper && finalView.components.length
      ? await import('./paper-graph.js').then(async m=>{
          const graph=await m.preparePaperGraph(finalView,jointCheck)
          return {graph,pythonVerification:m.pythonVerification(graph.nodes)}
        })
        .then(async ({graph,pythonVerification})=>{
          const installation=await import('./paper-install.js').then(m=>m.savePaperInstall(graph,root,formalRoot))
            .then(installation=>({installation}),e=>({installationError:installationDiagnostic(e)}))
          return {graph,pythonVerification,...installation}
        },e=>({graphError:installationDiagnostic(e)}))
      : {}
    const exportError='installationError' in graph || 'graphError' in graph
    const interrupted=repairs.filter(r=>r.status==='interrupted')
    const retryHint=interrupted.length ? interrupted.map(r=>{
      const action=!r.retryable || r.checksCorrections || r.checksDefect
        ? '请核对中断原因、检查脚本和审阅摘要后再决定是否恢复。'
        : !r.remainingRechecks ? '本项重验次数已用完。'
        : r.resumeRepairRounds ? '原稿重验计一次，其后最多使用 --repair --repair-rounds '+r.resumeRepairRounds+'。'
        : '仅剩一次重验，使用原稿和原检查，不开启修复。'
      return r.initialEntryId+' 的 DSH 会话中断。'+providerAction(r.interruptionKind)+action
    }).join(' ') : undefined
    emit('build', {...entryAddResult(finalView), ...graph, entryIds, jointCheck, formalInventoryRoot: formalRoot, plugins,
      ...(retryHint?{next:retryHint}:{}),
      ...(exportError ? {next:'本次安装结果已保留。请核对图谱或安装配置导出错误，再用 --resume 重验。'}
        : paper && ready ? {nextActions: entryIds.map(inspectFormalEntryAction), next: '准入已通过。使用本次返回的 Formal Entry ID 接入 Harness。'} : disputeActions.length ? {nextActions: [...disputeActions, ...finalView.nextActions]} : {}),
      ...(rounds ? {repairs, interruptedRepairs, checksDisputes} : {}),
      ...(rounds || values['freeze-checks'] ? {checksCorrections:repairs.reduce((sum,repair)=>sum+repair.checksCorrections,0), checksFrozen} : {})}, ready && !exportError ? 0 : 2)
  })
}

// A check script is preparation for admission. Generating one never promotes
// a component or erases evidence from a previous build.
function checksProgress(draft: EntryAddDraft, stopped: boolean) {
  const {components, ready} = entryAddDraftView(draft)
  const summary = componentSummary(components)
  const endpoint = creationEndpoint({...summary, ready, admissionStopped:stopped || Boolean(draft.localInventory || draft.lastBuild)})
  return {...summary, endpoint}
}

async function createChecks(args: string[],report=emit,reused?:SkillRecheckContinuation) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {draft: string, out: string, repair: boolean, 'repair-rounds':string, target: string, cases: string, 'paper-cases':boolean, 'keep-inputs':boolean, from:string, 'rule-ranges':string, previous: string, feedback: many, json: boolean}})
  uniqueOptions(tokens, ['feedback'])
  assert(values.draft && values.out?.trim(), 'create checks requires --draft ID --out FILE')
  assert(!values.feedback?.length || values.previous, '--feedback requires --previous FILE (the disputed check or paper cases)')
  assert(!values.previous || values.feedback?.length, '--previous requires at least one --feedback describing the disputed check defect')
  if (values.previous) assert(resolve(values.previous)!==resolve(values.out!),
    'the previous checks and the revised output must be distinct')
  const rounds = values.repair || values['repair-rounds'] !== undefined ? repairRounds(values['repair-rounds']) : 0
  assert(!values['paper-cases'] || values.cases, '--paper-cases requires --cases FILE')
  assert(!values['keep-inputs']||values['paper-cases']&&rounds&&!values.previous,
    '--keep-inputs requires --paper-cases --repair without --previous')
  const rangeFile=values['rule-ranges']
  if (values.from!==undefined || rangeFile!==undefined) assert(values.cases && (!values['paper-cases'] || rounds) &&
    values.from?.trim() && rangeFile?.trim(),'--from FILE --rule-ranges FILE requires --cases and, for new paper cases, --paper-cases --repair')
  assert(!rounds || values.cases, 'checks repair requires --cases FILE')
  // If the frozen pair cites supplementary passages, recheckSkill must
  // verify exactly those bytes before it can reuse the observation.
  assert(!reused||rounds&&values.cases&&!values['paper-cases']&&!values.previous,'reusing a blind observation requires the original fixed case and repair budget')
  let draft = await loadEntryAddDraft(values.draft)
  const revision = values.previous && !values.cases ? {
    previous: (await readIntakeFile(resolve(values.previous), false, maxCheckSourceBytes))!.toString('utf8'),
    feedback: values.feedback!.map(item => text(item, 'checks feedback', 4000)),
    ...(!draft.additionApprovedDigest && !draft.lastBuild && !draft.localInventory?{replaceUnapproved:true as const}:{}),
  } : undefined
  const auto = autoReceipt(draft)
  assert(auto || !values.target, '--target checks requires an auto draft')
  const selected=values.target ?? (auto && !checkTargets(auto).length && pythonTargets(auto).length===1 ?
    pythonTargets(auto)[0]!.id : undefined)
  const {pythonSubject,generatePythonChecks}=await import('./paper2plugin/python-cases.js')
  const subject=await pythonSubject(draft,selected)
  if (subject) {
    assert(!values.cases && !revision,'Python checks use --out FILE.json. Keep reviewed checks and select a new file for re-authoring.')
    const checks=await generatePythonChecks(subject,values.out!.trim())
    const base={draftId:draft.draftId,...checksProgress(draft,false)}
    if ('unavailable' in checks) {
      report('checks',{...base,generated:[],buildArgs:[],checkFailures:[{entryId:subject.entryId,
        target:subject.target,reason:checks.unavailable,sessions:checks.sessions}],next:'无法独立核对返回值，保留原组件和已审阅用例。'},2)
    } else {
      report('checks',{...base,...checks,generated:[checks],
        buildArgs:['--checks',(subject.target?subject.target+'=':'')+checks.out]},0)
    }
    return
  }
  assert(values.cases === undefined || (auto && values.cases.trim()), '--cases requires an auto draft and a synthetic cases file')
  const caseRevision=values.previous && values.cases ? {file:resolve(values.previous),
    feedback:values.feedback!.map(item=>text(item,'case review reason',4000))} : undefined
  if (caseRevision) {
    assert(values['paper-cases'] && rounds,'revising --cases requires --paper-cases --repair')
    assert(caseRevision.file!==resolve(values.cases!) && caseRevision.file!==resolve(values.out!),
      'the previous cases, new cases and checks must be distinct')
  }
  if (auto) {
    let targets = values.target || checkTargets(auto).length === 1 ? [checkedOutcome(auto, values.target)]
      : checkTargets(auto).map(t => checkedOutcome(auto, t.id))
    assert(targets.length > 0, pythonTargets(auto).length ? 'select a Python function or method with --target and --out FILE.json' :
      'reuse and script targets do not require independent checks')
    assert(targets.length === 1 || !revision, 'choose one --target when revising checks')
    if (values.cases) {
      const input = resolve(values.cases)
      assert(targets.every(t => resolve(targets.length > 1 ? join(values.out!, t.id + '.mjs') : values.out!) !== input),
        'checks output must differ from --cases')
    }
    assert(!rounds || targets.length === 1, 'select a single --target for Skill repair')
    let caseReview
    const files=values.from && rangeFile?{from:values.from,ranges:rangeFile}:undefined
    if (values['paper-cases']) {
      assert(targets.length===1,'select one --target for paper cases')
      const {preparePaperCases,CasePreparationFailure,ProbePreparationGap,ResultPreparationGap}=await import('./paper2plugin/skill-cases.js')
      const target=targets[0]!
      try {
        const prepared=await preparePaperCases(draft,target,resolve(values.cases!),rounds>0,caseRevision,files,
          {keepInputs:values['keep-inputs']===true})
        caseReview=prepared.caseReview
        draft=prepared.draft
        targets=[prepared.target]
      } catch(error) {
        if (!(error instanceof CasePreparationFailure) ||
            !error.preparation && !(error instanceof ProbePreparationGap || error instanceof ResultPreparationGap)) throw error
        // No approval, test or artifact is produced by a preparation report.
        const details=error instanceof ProbePreparationGap
          ? {gapDraftId:error.gapDraftId,precheckGap:error.precheckGap} : error instanceof ResultPreparationGap?{resultGap:error.resultGap}:{}
        const reason=installationDiagnostic(error)
        report('checks',{...checksProgress(draft,true),draftId:draft.draftId,generated:[],buildArgs:[],
          checkFailures:[{target:target.id,entryId:target.entryId,...details,reason,
            ...(error.preparation?{casePreparation:error.preparation,retryArgs:['create','checks',...args]}:{})}],
          next:reason},2)
        return
      }
    }
    if(rounds && !caseReview && !reused && !files) {
      const {reuseCasePreparation}=await import('./paper2plugin/skill-case-proof.js')
      try {
        const restored=await reuseCasePreparation(draft,targets[0]!,resolve(values.cases!))
        if(restored?.status==='unresolved'){
          report('checks',{...checksProgress(draft,true),review:entryAddDraftView(draft).review,draftId:draft.draftId,
            caseReview:restored,generated:[],buildArgs:[],
            checkFailures:[{target:targets[0]!.id,entryId:targets[0]!.entryId,reason:restored.reason}],
            next:restored.reason},2)
          return
        }
        caseReview=restored
      }catch(error){
        const {DshTaskInterruption}=await import('./paper2plugin/dsh-session.js')
        if(!(error instanceof DshTaskInterruption))throw error
        const {taskRecoveryBudget}=await import('./paper2plugin/admission-loop.js')
        report('checks',{...checksProgress(draft,true),review:entryAddDraftView(draft).review,draftId:draft.draftId,
          repair:{status:'interrupted',maxRounds:rounds,actualRechecks:0,...taskRecoveryBudget(rounds,0,false),
            history:[],reason:error.message,interruptionKind:error.kind,retryable:error.retryable,attempts:error.attempts},
          generated:[],buildArgs:[],next:'结果覆盖复核已暂停。保留原用例，恢复后继续同一检查。'},2)
        return
      }
    }
    const fixed = rounds ? await (await import('./paper2plugin/skill-recheck.js')).recheckSkill(draft, targets[0]!, resolve(values.cases!), rounds, caseReview,files,reused) : undefined
    if (fixed) {draft = fixed.draft; targets = [fixed.target]}
    const loadGuidance='DSH 未完成指定 Skill 的加载核验。核对名称、skill 参数和正文回执后，用原 --cases 文件复验。此次没有任务结果，不能据此改写原用例或判断正文有误。'
    const scopeGuidance='DSH 出现验收范围之外的工具调用或回执。保留原用例和已执行轮次，核对所需执行入口、绑定和实际调用情况；确认范围后再决定是否重验。'
    if (fixed && !fixed.taskCheck) {
      const {review} = entryAddDraftView(draft)
      const {retryable,remainingRechecks,resumeRepairRounds}=fixed.repair
      const next=fixed.repair.pendingSourceAuditSha256 ? '实跑与独立评审已完成。保留同一草稿、Profile、模型和原 --cases 路径，使用 --repair 只继续原文复核。'
        :fixed.repair.pendingRuleReview ? '已保存本次实际交付物与独立验收中已通过的部分。恢复完全相同的草稿和固定用例时继续未完成的独立审查。'
        :fixed.repair.interruptionKind==='skill-load' ? loadGuidance : fixed.repair.interruptionKind==='skill-scope' ? scopeGuidance : !retryable ? '任务中断。请先核对中断原因和已执行的操作，再决定是否恢复。'
        : !remainingRechecks ? '重验额度已用尽。保留原稿、原用例和中断记录，核对未完成的检查。'
        : resumeRepairRounds ? '请求暂停。恢复后用当前 draftId 和原 --cases，传入 --repair --repair-rounds '+resumeRepairRounds+'。'
        : '仅余一次无提示重验。核对原用例已有独立支持后，用当前 draftId 和原 --cases 实跑一次，省略 --repair。'
      report('checks', {...checksProgress(draft, true), review, draftId:draft.draftId, ...(caseReview?{caseReview}:{}), repair:fixed.repair, generated:[], buildArgs:[],
        next:providerAction(fixed.repair.interruptionKind)+next}, 2)
      return
    }
    let taskCheck=fixed?.taskCheck
    let directModeAudit:Awaited<ReturnType<typeof import('./paper2plugin/skill-cases.js').auditFrozenPaperCases>>
    if (!taskCheck && values.cases) {
      const {runSkillCases,parseSkillCases,maxSkillCaseBytes,auditFrozenPaperCases}=await import('./paper2plugin/skill-cases.js')
      try {
        const file=resolve(values.cases)
        const bytes=(await readIntakeFile(file,false,maxSkillCaseBytes))!
        if(parseSkillCases(bytes.toString('utf8')).acceptance){
          assert(targets.length===1,'source-rule acceptance requires a single reviewed skill')
          const {explainedSourceRules}=await import('./paper2plugin/skill-rule-contract.js')
          if(!caseReview){
            const {reuseCasePreparation}=await import('./paper2plugin/skill-case-proof.js')
            const restored=await reuseCasePreparation(draft,targets[0]!,file)
            if(restored?.status==='consistent')caseReview=restored
          }
          if(!caseReview||!('ruleDesign' in caseReview)||!explainedSourceRules(caseReview.ruleDesign)){
            directModeAudit=await auditFrozenPaperCases(draft,targets[0]!,file,intakeHash(bytes))
            assert(directModeAudit&&'mode' in directModeAudit&&directModeAudit.mode==='source-rules','missing independent source-rule mode review')
            if(directModeAudit.status!=='consistent'){
              report('checks',{...checksProgress(draft,true),draftId:draft.draftId,
                ...(caseReview?{caseReview}:{}),caseAudit:directModeAudit,generated:[],buildArgs:[],
                next:'独立复核未确认开放式验收方式。保留本次用例和原文规则，按复核结果准备适用的验收。'},2)
              return
            }
          }
        }
        taskCheck=await runSkillCases(draft,targets,file,caseReview?.casesSha256??intakeHash(bytes),undefined,files)
      } catch(error) {
        const {SkillExecutionInterruption,SkillRuleReviewInterruption}=await import('./paper2plugin/dsh-session.js')
        if(error instanceof SkillRuleReviewInterruption){
          report('checks',{...checksProgress(draft,true),draftId:draft.draftId,...(caseReview?{caseReview}:{}),
            interruptionKind:error.kind,retryable:error.retryable,attempts:error.attempts,pendingRuleReview:error.pending,
            generated:[],buildArgs:[],next:error.message+'。恢复原草稿和固定用例，继续未完成的独立审查。'},2)
          return
        }
        if (!(error instanceof SkillExecutionInterruption)) throw error
        report('checks',{...checksProgress(draft,true),draftId:draft.draftId,...(caseReview?{caseReview}:{}),
          interruptionKind:error.kind,retryable:error.retryable,attempts:error.attempts,
          generated:[],buildArgs:[],next:error.message+'。'+(error.kind==='skill-scope'?scopeGuidance:loadGuidance)},2)
        return
      }
    }
    const revisionInfo = {...(caseReview?{caseReview}:{}),...(directModeAudit?{caseAudit:directModeAudit}:{}),
      ...(fixed ? {draftId:draft.draftId, review:entryAddDraftView(draft).review, repair:fixed.repair} : {})}
    if (taskCheck && !taskCheck.passed) {
      const {nextActions} = entryAddDraftView(draft)
      const {review,caseAudit} = fixed?.repair.history.at(-1) ?? {}
      report('checks', {...checksProgress(draft, true), draftId:draft.draftId, ...revisionInfo, taskCheck, generated:[], buildArgs:[],
        nextActions:nextActions.filter(a => a.action === 'revise'),
        next:(taskCheck.findings ? taskCheck.findings+'。' : '')+(taskCheck.invalidResponse ? 'DSH 已加载 Skill。请按本轮公开 JSON 契约核对 results 数组中的每行结果及所需交付物。保留原稿与原用例，修正格式后复验。' :
          caseAudit?.issues?.includes('coverage') ? caseAudit.reason :
          caseAudit?.status==='disputed' || caseAudit?.status==='unresolved' ?
          '已保留原始用例。请按原文复核有争议的字段 '+caseAudit.disputed?.join(', ')+
            ('affectedPaths' in caseAudit&&caseAudit.affectedPaths?.length?'，重点核对 '+caseAudit.affectedPaths.join(', '):'')+
            (caseAudit.status==='disputed'?'。可用 --previous 原文件 --cases 新文件 --paper-cases --feedback 复核原因 --repair 另存 DSH 提案并重验。':'。'+caseAudit.reason)
          : review?.cause === 'unclear' ? (caseAudit?.status==='consistent' || caseReview ?
            '独立复算支持原预期。请按差异字段回查 Skill 步骤、输入口径和返回格式，保留原用例复验。' :
            '现有证据不足，请查看 repair.history 中最后一次 review.reason，补充依据后再修订。')
          : '按 taskCheck.differences 对照原文和合成输入。修订后用相同的 --cases 重新核对。')}, 2)
      return
    }
    const generated = []
    const checkFailures = []
    for (const target of targets) {
      const file = targets.length > 1 ? join(values.out!, target.id + '.mjs') : values.out!
      try {
        const g = await prepareGeneratedChecks(entryAddAcceptanceDigest(draft) + '/' + target.id,checkDraft(draft, target),file,revision)
        generated.push({...g, target: target.id, entryId: target.entryId})
      } catch (error) {
        if (!(error instanceof InvalidGeneratedChecks)) throw error
        checkFailures.push({target:target.id, entryId:target.entryId, reason:installationDiagnostic(error),
          ...(error.preparation?{checkPreparation:error.preparation}:{}),
          retryArgs:['create','checks','--draft',draft.draftId,'--target',target.id,'--out',file,
            ...(values.previous ? ['--previous',values.previous,...values.feedback!.flatMap(f=>['--feedback',f])] : [])]})
      }
    }
    report('checks', {...checksProgress(draft, !generated.length), draftId:draft.draftId, ...(taskCheck ? {taskCheck} : {}),
      ...(targets.length === 1 ? generated[0] : {}), generated, ...revisionInfo,
      ...(checkFailures.length ? {checkFailures, next:'保留已通过校验的检查文件。按 checkFailures 的 retryArgs 只重做失败项，审阅后再验收。'} : {}),
      buildArgs: generated.flatMap(g => ['--checks', g.target + '=' + g.out])}, checkFailures.length ? 2 : 0)
    return
  }
  try {
    const file=values.out!.trim()
    const generated=isPaperPluginDraft(draft) ?
      await prepareGeneratedChecks(entryAddAcceptanceDigest(draft),draft,file,revision):
      await generateChecksForDraft(draft,file,revision)
    report('checks', {...checksProgress(draft, false), ...generated}, 0)
  } catch (error) {
    if (!(error instanceof InvalidGeneratedChecks)) throw error
    report('checks', {...checksProgress(draft, true), draftId:draft.draftId, generated:[], buildArgs:[],
      checkFailures:[{reason:installationDiagnostic(error), retryArgs:['create','checks',...args],
        ...(error.preparation?{checkPreparation:error.preparation}:{})}],
      next:'独立检查脚本未通过校验。保留原组件和验收要求，只重做检查文件。'}, 2)
  }
}

// Maintainer batch work can run the same checks command in a shared named
// Profile without serializing independent tool-free authors to subprocesses.
export async function collectCreateChecks(args:string[],reused?:SkillRecheckContinuation) {
  let result:Record<string,unknown>|undefined,exitCode=0
  await createChecks(args,(action,payload,status=0)=>{
    assert(action==='checks'&&!result,'unexpected collected checks response')
    result={...payload,schemaVersion:1,kind:'create-checks'}
    exitCode=status
  },reused)
  assert(result,'missing checks response')
  return {result,exitCode}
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
    const {values, tokens} = parseArgs({args: rest, tokens: true, options: {draft: string, json: boolean, ...(action === 'revise' ? {feedback: string, role: string, target: string, expand:boolean, from:string, 'rule-ranges':string,'review-requirements':boolean,'refresh-source':boolean,'omit-unused-imports':boolean,'dataset-inputs':string,module:string,tests:string} : {}), ...(action === 'review' ? {graph:boolean} : {})}})
    uniqueOptions(tokens)
    assert(values.draft, action + ' requires --draft ID')
    if (action === 'review') {
      const view=await entryAddDraftCommand([], new Map([['--draft', values.draft]]), false)
      if (!values.graph) return emit('review',view)
      assert(view.jointCheck && view.draft.paper,'--graph requires a completed paper build')
      const {preparePaperGraph}=await import('./paper-graph.js')
      const graph=await preparePaperGraph(view,view.jointCheck)
      const changed=graph.nodes.some(n=>n.installationStatus && n.installationStatus!==n.runStatus)
      return emit('review',{...view,graph,...(changed ? {next:'单项验收与本轮交付结果不同。用 create build --draft '+view.draft.draftId+
        ' --resume 复查原组件及其组合。',resumeArgs:['create','build','--draft',view.draft.draftId,'--resume']} : {})})
    }
    assert(typeof values.feedback === 'string' && values.feedback, 'revise requires --feedback TEXT')
    const reviseRole = typeof values.role === 'string' ? values.role : undefined
    if(values.expand)assert(reviseRole && !values.target,'--expand requires --role without --target')
    const from=values.from,ranges=values['rule-ranges']
    let files
    const dataset=values['dataset-inputs']
    assert(dataset===undefined||typeof dataset==='string'&&dataset.length>0,'--dataset-inputs requires REF=ARG,ARG')
    if(values['refresh-source'] || values['omit-unused-imports'] || dataset!==undefined){
      const option=dataset!==undefined?'--dataset-inputs':values['omit-unused-imports']?'--omit-unused-imports':'--refresh-source'
      assert(values.target && !reviseRole && !values.expand && !values['review-requirements'] &&
        [values['refresh-source'],values['omit-unused-imports'],dataset!==undefined].filter(Boolean).length===1 &&
        from===undefined && ranges===undefined && values.module===undefined && values.tests===undefined,
        option+' requires one Python --target without other revision modes')
      files=dataset!==undefined?{datasetInputs:dataset}:{refreshSource:values['omit-unused-imports']?'select-imports' as const:true as const}
    }
    if(from!==undefined || ranges!==undefined){
      assert(typeof from==='string' && from.trim() && typeof ranges==='string' && ranges.trim(),
        'supplemental review requires --from ORIGINAL --rule-ranges JSON')
      files={from,ranges}
    }
    if(values.module!==undefined || values.tests!==undefined){
      assert(values.target && !files && !values.role && !values.expand && !values['review-requirements'] &&
        typeof values.module==='string' && values.module.trim() && typeof values.tests==='string' && values.tests.trim(),
        'local revision requires --target ID --module FILE --tests FILE without reassessment')
      const source=async(file:string)=>new TextDecoder('utf-8',{fatal:true}).decode(await readIntakeFile(resolve(file),false,600000))
      files={module:await source(values.module),tests:await source(values.tests)}
    }
    emit('revise',await reviseEntryAddDraft(values.draft,values.feedback,reviseRole,
      typeof values.target==='string'?values.target:undefined,files,values.expand===true,values['review-requirements']===true),2)
  } catch (error) {
    if (!(error instanceof EntryAddDraftOperationError)) throw error
    const saved = await entryAddDraftCommand([], new Map([['--draft', error.draftId]]), false)
    emit(action, {...entryAddResult(saved), error: {message: error.message}}, 1)
  }
}
