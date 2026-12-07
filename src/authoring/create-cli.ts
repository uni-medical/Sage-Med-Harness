// LOCKED: false
import assert from 'node:assert/strict'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {intakeHash} from '../entry/entry-intake-state.js'
import {installComponent} from '../install/index.js'
import {formalInventoryRoot, isFormalAdmission} from '../inventory/formal-inventory.js'
import {defaultUserInventoryRoot, loadUserInventoryContents, type UserEntry} from '../inventory/user-inventory.js'
import {text} from '../metaharness/manifest.js'
import {loadSettings} from '../metaharness/settings.js'
import {captureOpenPaper, isPmcid, literatureQuery, searchLiterature} from '../paper2plugin/literature.js'
import type {PaperMaterial} from '../paper2plugin/index.js'
import {isPaperPlugin, maxPaperRepairRounds, readPaperAdmission, repairPaperPlugin} from '../paper2plugin/repair.js'
import {loadSearchSnapshot} from '../search/search-cli.js'
import {entryAddDraftCommand, entryAddQueryCommand, EntryAddDraftOperationError, loadEntryAddDraft, reviseEntryAddDraft} from './entry-add-draft.js'
import {capturePaperInput, defaultPaperQuery} from './entry-add-paper.js'
import {readEntryChecks, runEntryChecks} from './entry-check-cli.js'
import {entryAddResult} from './entry-edit-cli.js'
import {parseEntryHarness} from './entry-harness.js'
import {generatedPluginArtifact, generatedPluginSource} from './generated-plugin-install.js'
import {installationDiagnostic} from './user-entry-install-check.js'
import {userPluginDirectory} from './user-plugin-files.js'

const help = `sagemed-cli create — 从需求或论文发现、生成与验收组件

  create search QUERY [--limit N]                              检索 Europe PMC
  create draft QUERY [--interactive]                          按需求复用、组合或调研
  create draft [QUERY] --paper FILE [--paper FILE ...]          读取本地 PDF 或文本
  create draft [QUERY] --search-papers [--search-query QUERY] [--limit N]
  create draft [QUERY] --pmcid PMC_ID [--pmcid PMC_ID ...]        获取指定论文全文
  create draft --draft ID [--interactive]                     续接已有草稿
  create review --draft ID                                     读取当前草稿和审阅摘要
  create revise --draft ID --feedback TEXT                     按意见生成子草稿
  create build --draft ID --accept DIGEST [--checks FILE] [--repair | --repair-rounds N]
  create check --id ENTRY_ID [--id ENTRY_ID ...] [--checks FILE]
  create repair --id ENTRY_ID [--rounds N]                      修复已绑定验收的论文插件
  create install --id ENTRY_ID --profile NAME [--home DIR]      安装 Formal 论文插件
  create history [ID]                                          查看草稿历史

文档草稿可选 --role ROLE、--replaces PACKAGE,...、--module FILE --tests FILE、--self-checks FILE。
默认按四维证据生成机制插件。指定 --role 时可加 --new-plugin 明确生成新插件。
ROLE 可用 environment、orchestration、contextMemory、permissions、evaluationFeedback。
--self-checks 随插件打包执行 node:test。build 和 check 的 --checks 绑定独立 runtimeCheck 与 integrationCheck。
build 使用当前 review.digest。phase=produce 时生成后再次审阅，phase=add 时确认组件并执行准入。
build 加 --repair 可在验收失败后修复论文插件。默认最多 ${maxPaperRepairRounds} 轮，也可用 --repair-rounds N。
正式验收通过返回 0，等待审阅或验收未通过返回 2，输入或执行错误返回 1。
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

/** 数据：需求或冻结文档；算法：根据输入选择已有调研流程或文献全文，并写入共用草稿。 */
async function createDraft(args: string[]) {
  const {values, positionals, tokens} = parseArgs({args, allowPositionals: true, tokens: true, options: {
    draft: string, interactive: boolean, paper: many, pmcid: many, role: string, replaces: string,
    module: string, tests: string, 'self-checks': string, 'search-papers': boolean, 'search-query': string,
    limit: string, 'new-plugin': boolean, json: boolean,
  }})
  uniqueOptions(tokens, ['paper', 'pmcid'])
  assert(positionals.length <= 1, 'provide one quoted component task')
  const paths = values.paper ?? [], ids = values.pmcid ?? []
  const sources = [paths.length > 0, ids.length > 0, values['search-papers']].filter(Boolean)
  assert(sources.length <= 1, 'choose --paper, --pmcid or --search-papers')
  const document = sources.length === 1
  assert(values.draft === undefined || /^a-[a-f0-9]{20}$/.test(values.draft), 'invalid draft ID')
  assert(paths.length <= 6 && new Set(paths.map(path => resolve(path))).size === paths.length, 'provide up to six distinct --paper files')
  assert(ids.length <= 6 && ids.every(isPmcid) && new Set(ids).size === ids.length, 'provide up to six distinct PMCIDs such as PMC1234567')
  assert(values['search-papers'] || values['search-query'] === undefined && values.limit === undefined, '--search-query and --limit require --search-papers')
  assert(!values['search-papers'] || positionals.length || values['search-query'], '--search-papers needs a task or --search-query')
  const custom = ['role', 'replaces', 'module', 'tests', 'self-checks', 'new-plugin'] as const
  assert(document || custom.every(key => values[key] === undefined), 'role and implementation options require document input')
  assert(values.draft ? !document && !positionals.length : document || positionals.length, 'provide a task, document inputs or --draft ID')
  assert((values.module === undefined) === (values.tests === undefined), '--module and --tests must be supplied together')
  assert(values.replaces === undefined || values.role, '--replaces requires an explicit --role')
  assert(!values['new-plugin'] || values.role && values.module === undefined, '--new-plugin requires --role and model generation')
  assert(values['self-checks'] === undefined || values.role || values.module !== undefined, '--self-checks requires a single role or supplied implementation')
  for (const field of ['paper', 'module', 'tests', 'self-checks'] as const) {
    const value = values[field]
    if (value !== undefined) assert([value].flat().every(path => path.trim()), '--' + field + ' requires a file path')
  }
  if (values.role !== undefined) parseEntryHarness({role: values.role, ...(values.replaces === undefined ? {} : {replaces: values.replaces.split(',')})})
  const query = positionals[0] ?? (document ? defaultPaperQuery : undefined)
  const queries = query === undefined ? [] : [text(query, 'component task', 1200).trim()]

  const options = new Map<string, string>()
  if (values.draft) options.set('--draft', values.draft)
  let search: Awaited<ReturnType<typeof searchLiterature>> | undefined
  if (document) {
    let materials: PaperMaterial[] | undefined
    if (paths.length) options.set('--paper', JSON.stringify(paths))
    else {
      if (values['search-papers']) {
        const limit = searchLimit(values.limit)
        search = await searchLiterature(values['search-query'] ?? await literatureQuery(positionals[0]!), limit)
      }
      const selected = search ? search.candidates.flatMap(row => row.pmcid && row.openFullText ? [row.pmcid] : []) : ids
      materials = []
      const unavailable: Array<{pmcid: string; reason: string}> = []
      for (const pmcid of selected) {
        try {materials.push(await captureOpenPaper(pmcid))}
        catch (error) {unavailable.push({pmcid, reason: installationDiagnostic(error)})}
        if (search && materials.length) break
      }
      if (!materials.length || !search && unavailable.length) {
        emit('draft', {status: 'materials-required', ready: false, ...(search ? {search} : {}), unavailable}, 2)
        return
      }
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

/** 数据：审阅摘要和独立检查；算法：采纳普通与论文草稿，对失败的论文实现按需接续修复。 */
async function createBuild(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {
    draft: string, accept: string, checks: string, repair: boolean, 'repair-rounds': string, json: boolean,
  }})
  uniqueOptions(tokens)
  assert(values.draft && values.accept && /^[a-f0-9]{64}$/.test(values.accept), 'build requires --draft ID and --accept DIGEST')
  const rounds = values.repair || values['repair-rounds'] !== undefined ? repairRounds(values['repair-rounds']) : 0
  const draft = await loadEntryAddDraft(values.draft)
  const receipt = draft.receipt as {entries?: Array<{type?: string; route?: string}>; reuseEntryIds?: string[]} | undefined
  const paper = !!(draft.paper && receipt?.entries?.length && receipt.entries.every(entry => entry.type === 'dsh-plugin' && entry.route === 'paper'))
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
  const final = repairs.length || interruptedRepairs.length ? {
    nextActions: plugins.map(plugin => ({action: 'inspect-entry', args: ['inspect', plugin.entryId], description: '读取已准入的 Formal Entry。'})),
    next: ready ? '通过验收的版本已进入 Formal，可按 Entry ID 接入 Harness。' : '阅读修复记录与阻塞原因，按当前 Candidate ID 继续诊断。',
  } : {}
  emit('build', {...entryAddResult(result), ready, status, entryIds, formalInventoryRoot: formalRoot, plugins, ...final,
    ...(rounds ? {repairs, interruptedRepairs} : {})}, ready ? 0 : 2)
}

async function createCheck(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {id: many, checks: string, json: boolean}})
  uniqueOptions(tokens, ['id'])
  const ids = values.id ?? []
  const checks = values.checks === undefined ? undefined : await readEntryChecks(values.checks)
  const result = await runEntryChecks(ids, checks)
  const plugins = await verifiedPlugins(result.checks.filter(row => row.trust === 'formal').map(row => row.entryId), result.inventoryRoot, checks && intakeHash(checks))
  emit('check', {...result, status: result.ready ? 'ready' : 'verification-required', plugins}, result.ready ? 0 : 2)
}

async function createRepair(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {id: string, rounds: string, json: boolean}})
  uniqueOptions(tokens)
  assert(values.id, 'repair requires --id ENTRY_ID')
  const root = defaultUserInventoryRoot()
  const result = await repairPaperPlugin(values.id, root, repairRounds(values.rounds))
  const plugins = result.ready ? await verifiedPlugins([result.entryId], root, result.checksSha256) : []
  const ready = plugins.length === 1
  const current = result.ready && !ready ? {status: 'blocked', reason: 'Current Formal evidence no longer matches this repair.'} : {}
  emit('repair', {...result, ...current, ready, plugins}, ready ? 0 : 2)
}

async function createInstall(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {id: string, profile: string, home: string, json: boolean}})
  uniqueOptions(tokens)
  assert(values.id && values.profile && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(values.profile), 'install requires --id and a valid --profile name')
  assert(values.home === undefined || values.home.trim(), '--home requires a directory')
  const {entries} = await loadUserInventoryContents()
  const row = entries.find(entry => entry.id === values.id && isPaperPlugin(entry) && isFormalAdmission(entry))
  assert(row, 'install requires a checked Formal paper Plugin')
  const snapshot = await loadSearchSnapshot()
  assert(snapshot.entries.some(entry => entry.id === row.id && entry.trust === 'formal' && entry.searchable && !entry.planned), 'paper Plugin is excluded or unavailable')
  const artifact = generatedPluginArtifact(row), source = generatedPluginSource(artifact)
  const dshHome = resolve(values.home ?? (await loadSettings()).home)
  await snapshot.assertCurrent()
  const installation = await installComponent(source, {type: 'dsh-plugin', entryTrust: 'formal', allowUnreviewed: true,
    profile: values.profile, dshHome, configureUserPath: false, generatedPluginArtifact: artifact})
  emit('install', {entryId: row.id, entryVersion: row.version, dshHome, installation}, installation.status === 'installed' ? 0 : 2)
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
    if (action === 'check') return await createCheck(rest)
    if (action === 'repair') return await createRepair(rest)
    if (action === 'install') return await createInstall(rest)
    if (action === 'history') return (await import('./entry-add-history.js')).entryAddHistoryCommand(rest)
    if (action === 'search') {
      const {values, positionals, tokens} = parseArgs({args: rest, allowPositionals: true, tokens: true, options: {limit: string, json: boolean}})
      uniqueOptions(tokens)
      assert(positionals.length === 1, 'search requires one quoted literature query')
      return emit('search', await searchLiterature(positionals[0]!, searchLimit(values.limit)))
    }
    assert(action === 'review' || action === 'revise', 'create requires a subcommand; see create --help')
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
