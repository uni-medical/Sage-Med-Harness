// LOCKED: false
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {intakeHash} from '../entry/entry-intake-state.js'
import {formalInventoryRoot, isFormalAdmission} from '../inventory/formal-inventory.js'
import {loadUserInventoryContents, type UserEntry} from '../inventory/user-inventory.js'
import {text} from '../metaharness/manifest.js'
import {captureOpenPaper, captureWebOrRepoSource, isPmcid, isPublicHttpsUrl, literatureQuery, searchLiterature} from '../paper2plugin/literature.js'
import type {PaperMaterial} from '../paper2plugin/index.js'
import {isPaperPlugin, maxPaperRepairRounds, readPaperAdmission, repairPaperPlugin} from '../paper2plugin/repair.js'
import {entryAddDraftCommand, entryAddQueryCommand, EntryAddDraftOperationError, inspectFormalEntryAction, loadEntryAddDraft, reviseEntryAddDraft} from './entry-add-draft.js'
import {capturePaperInput, defaultPaperQuery, isPaperPluginDraft} from './entry-add-paper.js'
import {readEntryChecks} from '../cli/install-execution.js'
import {entryAddResult} from './entry-edit-cli.js'
import {parseEntryHarness} from './entry-harness.js'
import {generatedPluginArtifact, generatedPluginSource} from './generated-plugin-install.js'
import {installationDiagnostic} from './user-entry-install-check.js'
import {userPluginDirectory} from './user-plugin-files.js'

const help = `sagemed-cli create — 从自然语言、论文或仓库创造并准入组件

  create "需求" [--from SOURCE] [--search-papers] [--offline]  直接起草（可省略 draft）
  create draft [QUERY] [--from FILE|PMC_ID|URL] [--paper ...]  显式起草（支持最多 6 份材料）
  create review --draft ID                                     读取当前草稿和审阅摘要
  create revise --draft ID --feedback TEXT                     按意见生成子草稿
  create build --draft ID --accept DIGEST [--checks FILE] [--repair]
  create history [ID]                                          查看草稿历史

--from 自动识别本地文件（PDF/文本）、PMCID（如 PMC7094941）、GitHub 仓库 URL 或公开 HTTPS 文档；--paper/--pmcid 保留兼容。
不传参考源时：先查现有 Formal 目录；未配 entry-service 时自动用本地模型结合公开文献/仓库检索兜底（加 --offline 仅查本地）。
论文 Plugin 的 --repair 需配合 --checks FILE，每个插件默认最多修复五轮。
高级选项：--role ROLE、--replaces PKG,...、--module FILE --tests FILE、--self-checks FILE、--new-plugin、--repair-rounds N。
安装组件请用 sagemed-cli install <ENTRY_ID> [--profile NAME]；三阶段复查请用 sagemed-cli install verify <ENTRY_ID> [--checks FILE]（兼容 check --scope entry）；本地安装修复请用 sagemed-cli install repair run <ENTRY_ID>。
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
    draft: string, interactive: boolean, from: many, paper: many, pmcid: many, role: string, replaces: string,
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
  const custom = ['role', 'replaces', 'module', 'tests', 'self-checks', 'new-plugin'] as const
  assert(document || custom.every(key => values[key] === undefined), 'role and implementation options require document input')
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
  const query = positionals[0] ?? (document ? defaultPaperQuery : undefined)
  const queries = query === undefined ? [] : [text(query, 'component task', 1200).trim()]

  const options = new Map<string, string>()
  if (values.draft) options.set('--draft', values.draft)
  if (values.offline) options.set('--offline', '1')
  let search: Awaited<ReturnType<typeof searchLiterature>> | undefined
  if (document) {
    const localFiles: string[] = []
    const remotePmcids: string[] = [...pmcids]
    const remoteUrls: string[] = []
    for (const item of fromList) {
      const trimmed = item.trim()
      if (isPmcid(trimmed) && !existsSync(resolve(trimmed))) remotePmcids.push(trimmed)
      else if (isPublicHttpsUrl(trimmed)) remoteUrls.push(trimmed)
      else localFiles.push(trimmed)
    }
    let materials: PaperMaterial[] | undefined
    if (remotePmcids.length || remoteUrls.length || values['search-papers']) {
      materials = []
      for (const file of localFiles) materials.push(await (await import('../paper2plugin/index.js')).capturePaper(file))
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
      for (const url of remoteUrls) {
        try {materials.push(await captureWebOrRepoSource(url))}
        catch (error) {unavailable.push({target: url, reason: installationDiagnostic(error)})}
      }
      if (!materials.length || (!values['search-papers'] && unavailable.length)) {
        emit('draft', {status: 'materials-required', ready: false, ...(search ? {search} : {}), unavailable}, 2)
        return
      }
    } else {
      options.set('--paper', JSON.stringify(localFiles))
    }
    for (const field of ['role', 'replaces', 'module', 'tests'] as const) if (values[field] !== undefined) options.set('--' + field, values[field])
    if (values['self-checks'] !== undefined) options.set('--checks', values['self-checks'])
    const input = await capturePaperInput(options, materials)
    options.clear()
    const frozen = {...input, ...(values['new-plugin'] ? {generatePlugin: true} : {}), ...(search ? {literatureQuery: search.query} : {})}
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

async function verifiedPlugins(ids: string[], root: string, checksSha256?: string) {
  if (!ids.length) return []
  const {entries} = await loadUserInventoryContents(root)
  const plugins = []
  for (const row of entries.filter(row => ids.includes(row.id) && isPaperPlugin(row) && isFormalAdmission(row))) {
    if (!checksSha256 || (await readPaperAdmission(row, root))?.checksSha256 === checksSha256) plugins.push(verifiedPlugin(row, root))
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

/** 数据：审阅摘要和独立检查；算法：采纳普通与论文草稿并执行准入，可选自动修复失败的论文插件。 */
async function createBuild(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {
    draft: string, accept: string, checks: string, repair: boolean, 'repair-rounds': string, json: boolean,
  }})
  uniqueOptions(tokens)
  assert(values.draft && values.accept && /^[a-f0-9]{64}$/.test(values.accept), 'build requires --draft ID and --accept DIGEST')
  const rounds = values.repair || values['repair-rounds'] !== undefined ? repairRounds(values['repair-rounds']) : 0
  const draft = await loadEntryAddDraft(values.draft)
  const receipt = draft.receipt as {reuseEntryIds?: string[]} | undefined
  const paper = isPaperPluginDraft(draft)
  assert(values.checks === undefined || draft.status === 'produced' && !receipt?.reuseEntryIds?.length,
    '--checks applies when accepting produced Entries for admission')
  assert(!rounds || paper && values.checks, 'build repair requires a produced paper Plugin and --checks FILE')
  const checks = values.checks === undefined ? undefined : await readEntryChecks(values.checks)
  const checksSha256 = checks && intakeHash(checks)
  const options = new Map([['--draft', draft.draftId], ['--confirm', values.accept]])
  const result = await entryAddQueryCommand([], options, true, checks)
  const local = result.draft.localInventory, ids = local?.status === 'added' && 'entryIds' in local ? local.entryIds : []
  const root = result.inventoryRoot, formalRoot = formalInventoryRoot(root)
  let entryIds = ids, plugins = await verifiedPlugins(ids, root, checksSha256)
  const repairs: Awaited<ReturnType<typeof repairPaperPlugin>>[] = []
  const interruptedRepairs: Array<{entryId: string; reason: string}> = []
  if (rounds && plugins.length !== ids.length) {
    for (const id of ids.filter(id => !plugins.some(plugin => plugin.entryId === id))) {
      try {repairs.push(await repairPaperPlugin(id, root, rounds, checksSha256))}
      catch (error) {interruptedRepairs.push({entryId: id, reason: installationDiagnostic(error)})}
    }
    entryIds = ids.map(id => repairs.find(repair => repair.initialEntryId === id)?.entryId ?? id)
    plugins = await verifiedPlugins(entryIds, root, checksSha256)
  }
  const ready = paper ? ids.length > 0 && ids.length === plugins.length : result.ready
  const status = ready ? 'ready' : result.completed ? 'verification-required' : result.status
  emit('build', {...entryAddResult(result), ready, status, entryIds, formalInventoryRoot: formalRoot, plugins,
    ...(paper && ready ? {nextActions: entryIds.map(inspectFormalEntryAction), next: '准入已通过。使用本次返回的 Formal Entry ID 接入 Harness。'} : {}),
    ...(rounds ? {repairs, interruptedRepairs} : {})}, ready ? 0 : 2)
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
    if (action === 'history') return (await import('./entry-add-history.js')).entryAddHistoryCommand(rest)
    assert(action !== 'check', 'use sagemed-cli check --scope entry --id ENTRY_ID [--checks FILE]')
    assert(action !== 'install', 'use sagemed-cli install <ENTRY_ID> --profile NAME')
    assert(action !== 'search', 'use sagemed-cli search QUERY for components, or create "QUERY" --search-papers for literature')
    assert(action !== 'repair', 'use create build --draft ID --accept DIGEST --checks FILE --repair, or create revise')
    if (action !== 'review' && action !== 'revise') {
      return await createDraft(args)
    }
    const {values, tokens} = parseArgs({args: rest, tokens: true, options: {draft: string, json: boolean, ...(action === 'revise' ? {feedback: string} : {})}})
    uniqueOptions(tokens)
    assert(values.draft, action + ' requires --draft ID')
    if (action === 'review') return emit('review', await entryAddDraftCommand([], new Map([['--draft', values.draft]]), false))
    assert(typeof values.feedback === 'string' && values.feedback, 'revise requires --feedback TEXT')
    emit('revise', await reviseEntryAddDraft(values.draft, values.feedback), 2)
  } catch (error) {
    if (!(error instanceof EntryAddDraftOperationError)) throw error
    const saved = await entryAddDraftCommand([], new Map([['--draft', error.draftId]]), false)
    emit(action, {...entryAddResult(saved), error: {message: error.message}}, 1)
  }
}
