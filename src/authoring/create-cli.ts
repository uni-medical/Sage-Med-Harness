// LOCKED: false
import assert from 'node:assert/strict'
import {join, resolve} from 'node:path'
import {parseArgs} from 'node:util'
import {intakeHash} from '../entry/entry-intake-state.js'
import {formalInventoryRoot, isFormalAdmission} from '../inventory/formal-inventory.js'
import {loadUserInventoryContents, type UserEntry} from '../inventory/user-inventory.js'
import {text} from '../metaharness/manifest.js'
import {captureOpenPaper, isPmcid} from '../paper2plugin/literature.js'
import type {PaperMaterial} from '../paper2plugin/index.js'
import {isPaperPlugin, readPaperAdmission} from '../paper2plugin/repair.js'
import {entryAddDraftCommand, entryAddQueryCommand, EntryAddDraftOperationError, loadEntryAddDraft, reviseEntryAddDraft} from './entry-add-draft.js'
import {capturePaperInput, defaultPaperQuery} from './entry-add-paper.js'
import {readEntryChecks} from './entry-check-cli.js'
import {entryAddResult} from './entry-edit-cli.js'
import {parseEntryHarness} from './entry-harness.js'
import {generatedPluginArtifact, generatedPluginSource} from './generated-plugin-install.js'
import {installationDiagnostic} from './user-entry-install-check.js'
import {userPluginDirectory} from './user-plugin-files.js'

const help = `sagemed-cli create — 从需求或论文创造并准入组件

  create draft QUERY [--interactive]                           按需求复用、组合或调研
  create draft [QUERY] --paper FILE [--paper FILE ...]         读取本地 PDF 或文本
  create draft [QUERY] --pmcid PMC_ID [--pmcid PMC_ID ...]     获取指定论文全文
  create draft --draft ID [--interactive]                      续接已有草稿
  create review --draft ID                                     读取当前草稿和审阅摘要
  create revise --draft ID --feedback TEXT                     按意见生成子草稿
  create build --draft ID --accept DIGEST [--checks FILE]      按摘要确认构建与准入
  create history [ID]                                          查看草稿历史

文档草稿可选 --role ROLE、--replaces PACKAGE,...、--module FILE --tests FILE、--self-checks FILE。
默认按四维证据生成机制插件。指定 --role 时可加 --new-plugin 明确生成新插件。
ROLE 可用 environment、orchestration、contextMemory、permissions、evaluationFeedback。
--self-checks 随插件打包执行 node:test。build 的 --checks 绑定独立 runtimeCheck 与 integrationCheck。
build 使用当前 review.digest。phase=produce 时生成后再次审阅，phase=add 时确认组件并执行准入。
复查已登记组件请用 check --scope entry；安装请用 install / metaharness install。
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

/** 数据：需求或冻结文档；算法：根据输入选择已有调研流程或指定文献全文，并写入共用草稿。 */
async function createDraft(args: string[]) {
  const {values, positionals, tokens} = parseArgs({args, allowPositionals: true, tokens: true, options: {
    draft: string, interactive: boolean, paper: many, pmcid: many, role: string, replaces: string,
    module: string, tests: string, 'self-checks': string, 'new-plugin': boolean, json: boolean,
  }})
  uniqueOptions(tokens, ['paper', 'pmcid'])
  assert(positionals.length <= 1, 'provide one quoted component task')
  const paths = values.paper ?? [], ids = values.pmcid ?? []
  const sources = [paths.length > 0, ids.length > 0].filter(Boolean)
  assert(sources.length <= 1, 'choose --paper or --pmcid')
  const document = sources.length === 1
  assert(values.draft === undefined || /^a-[a-f0-9]{20}$/.test(values.draft), 'invalid draft ID')
  assert(paths.length <= 6 && new Set(paths.map(path => resolve(path))).size === paths.length, 'provide up to six distinct --paper files')
  assert(ids.length <= 6 && ids.every(isPmcid) && new Set(ids).size === ids.length, 'provide up to six distinct PMCIDs such as PMC1234567')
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
  if (document) {
    let materials: PaperMaterial[] | undefined
    if (paths.length) options.set('--paper', JSON.stringify(paths))
    else {
      materials = []
      const unavailable: Array<{pmcid: string; reason: string}> = []
      for (const pmcid of ids) {
        try {materials.push(await captureOpenPaper(pmcid))}
        catch (error) {unavailable.push({pmcid, reason: installationDiagnostic(error)})}
      }
      if (!materials.length || unavailable.length) {
        emit('draft', {status: 'materials-required', ready: false, unavailable}, 2)
        return
      }
    }
    for (const field of ['role', 'replaces', 'module', 'tests'] as const) if (values[field] !== undefined) options.set('--' + field, values[field])
    if (values['self-checks'] !== undefined) options.set('--checks', values['self-checks'])
    const input = await capturePaperInput(options, materials)
    options.clear()
    const frozen = {...input, ...(values['new-plugin'] ? {generatePlugin: true} : {})}
    options.set('--paper-input', JSON.stringify(frozen))
  }

  if (values.interactive) {
    const {entryAddInteraction} = await import('./entry-add-interactive.js')
    const {result, exitCode} = await entryAddInteraction(queries, options)
    emit('draft', {...result}, exitCode === 0 && !result.ready ? 2 : exitCode)
    return
  }
  const result = await entryAddQueryCommand(queries, options, false)
  emit('draft', {...entryAddResult(result)}, result.ready ? 0 : 2)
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

/** 数据：审阅摘要和独立检查；算法：采纳普通与论文草稿并执行准入。 */
async function createBuild(args: string[]) {
  const {values, tokens} = parseArgs({args, tokens: true, options: {
    draft: string, accept: string, checks: string, json: boolean,
  }})
  uniqueOptions(tokens)
  assert(values.draft && values.accept && /^[a-f0-9]{64}$/.test(values.accept), 'build requires --draft ID and --accept DIGEST')
  const draft = await loadEntryAddDraft(values.draft)
  const receipt = draft.receipt as {entries?: Array<{type?: string; route?: string}>; reuseEntryIds?: string[]} | undefined
  const paper = !!(draft.paper && receipt?.entries?.length && receipt.entries.every(entry => entry.type === 'dsh-plugin' && entry.route === 'paper'))
  assert(values.checks === undefined || draft.status === 'produced' && !receipt?.reuseEntryIds?.length,
    '--checks applies when accepting produced Entries for admission')
  const checks = values.checks === undefined ? undefined : await readEntryChecks(values.checks)
  const checksSha256 = checks && intakeHash(checks)
  const options = new Map([['--draft', draft.draftId], ['--confirm', values.accept]])
  const result = await entryAddQueryCommand([], options, true, checks)
  const local = result.draft.localInventory, ids = local?.status === 'added' && 'entryIds' in local ? local.entryIds : []
  const root = result.inventoryRoot, formalRoot = formalInventoryRoot(root)
  const plugins = await verifiedPlugins(ids, root, checksSha256)
  const ready = paper ? ids.length > 0 && ids.length === plugins.length : result.ready
  const status = ready ? 'ready' : result.completed ? 'verification-required' : result.status
  emit('build', {...entryAddResult(result), ready, status, entryIds: ids, formalInventoryRoot: formalRoot, plugins}, ready ? 0 : 2)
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
    assert(action !== 'install', 'use sagemed-cli install / metaharness install')
    assert(action !== 'search', 'create only handles draft/review/revise/build/history; supply --paper FILE or --pmcid PMC_ID to create draft')
    assert(action !== 'repair', 'use create revise --draft ID --feedback TEXT to revise a draft and rebuild')
    assert(action === 'review' || action === 'revise', 'create supports draft, review, revise, build, history; see create --help')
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
