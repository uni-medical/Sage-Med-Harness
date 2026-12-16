// LOCKED: false
import {resolve} from 'node:path'
import {access} from 'node:fs/promises'
import {editEntry, parseEntryEditPatch} from '../../core/catalog/entry-edit-policy.js'
import {run} from '../../core/shared/process.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'
import {addUserEntries, type UserEntry} from '../../core/catalog/user-inventory.js'
import {resourceHint} from '../../core/catalog/required-resources.js'
import {completedReuse, verifyWithRecovery} from './paper2plugin/admission-loop.js'
import {checkUserEntryInstallations, installationDiagnostic} from './user-entry-install-check.js'

export const entryEditHelp = `dsh-med metaharness edit：Entry 编辑与 API 配置

  update    查看或修改名称、描述和标签
  exclude   取消参与搜索
  restore   恢复参与搜索

  dsh-med metaharness edit update ID [--name TEXT] [--description TEXT] [--tags A,B]
  dsh-med metaharness edit --id ID --revision N --reason TEXT [--patch FILE | --patch-json JSON] [--add-entry ID] [--remove-entry ID]
  dsh-med metaharness edit exclude ID
  dsh-med metaharness edit restore ID

update 只带 ID 查看当前字段；带字段参数时修改，自动记录操作原因。exclude/restore 直接生效。
创造组件使用 sagemed-cli create --help
完整帮助：dsh-med metaharness edit --help-all
`
export const entryEditFullHelp = `${entryEditHelp}
  dsh-med metaharness edit api configure NAME --base-url URL (--key-env ENV | --public)
  dsh-med metaharness edit api remove NAME

API 配置只保存地址与密钥环境变量名；公开 API 使用 --public。
`
/** 数据：Entry 操作、ID 与展示字段；算法：update 无字段时只读当前值，有字段时写入旁路策略并自动记录操作。 */
export async function entryEditCommand(args: string[]): Promise<void> {
  if (!args.length || args.length === 1 && ['--help','-h','--help-all'].includes(args[0]!)) {process.stdout.write(args[0] === '--help-all' || args[1] === '--help-all' ? entryEditFullHelp : entryEditHelp);return}
  if (args.length === 2 && ['--help','-h','--help-all'].includes(args[1]!)) {process.stdout.write(args[0] === '--help-all' || args[1] === '--help-all' ? entryEditFullHelp : entryEditHelp);return}
  const [action,...rest] = args
  if (action !== 'update' && action !== 'exclude' && action !== 'restore') throw Error('metaharness edit 提供 update、exclude、restore；创造使用 create，API 配置使用 api 子组')
  const values = new Map<string,string>(), ids: string[] = []
  for (let index = 0; index < rest.length; index++) {
    const key = rest[index]!
    if (!key.startsWith('-')) {ids.push(key);continue}
    if (action !== 'update' || !['--name','--description','--tags'].includes(key) || values.has(key)) throw Error('unknown or duplicate metaharness edit option: ' + key)
    const value = rest[++index]
    if (value === undefined || value.startsWith('--')) throw Error(key + ' requires a value')
    values.set(key,value)
  }
  if (ids.length !== 1) throw Error('提供一个准确的 Entry ID')
  if (action === 'update' && !values.size) {
    const {loadSearchSnapshot} = await import('../search/search-cli.js')
    const entry = (await loadSearchSnapshot(undefined, undefined, 'all')).entries.find(entry => entry.id === ids[0])
    if (!entry) throw Error('unknown Entry ID')
    const fields = {id:entry.id,name:entry.name,description:entry.description,tags:entry.tags}
    process.stdout.write(process.stdout.isTTY ? `${fields.id}\nname: ${fields.name}\ndescription: ${fields.description}\ntags: ${fields.tags.join(', ') || '(空)'}\n` : JSON.stringify(fields,null,2)+'\n')
    return
  }
  const patch = action === 'update' ? parseEntryEditPatch(Object.fromEntries([...values].map(([key,value]) => [key.slice(2), key === '--tags' ? value.trim() ? value.split(',').map(tag => tag.trim()) : [] : value]))) : undefined
  const reason = action === 'update' ? 'CLI 修改展示字段：' + Object.keys(patch!).join('、') : action === 'exclude' ? 'CLI 取消参与搜索' : 'CLI 恢复参与搜索'
  const result = await editEntry({id:ids[0]!,operation:action,reason,apply:true,catalogRoot:PACKAGE_ROOT,...(patch ? {patch} : {})})
  process.stdout.write(process.stdout.isTTY ? `已${action === 'update' ? '修改' : action === 'exclude' ? '取消搜索' : '恢复搜索'}：${ids[0]}\n` : JSON.stringify(result,null,2)+'\n')
}

/** 数据：catalog 维护参数；算法：仅承接本地 intake 工作区恢复，不维护外部生产服务。 */
export async function entryMaintenanceCommand(args: string[]): Promise<void> {
  const [action,...rest] = args, options = new Map<string,string>(), positional: string[] = []; let apply = false
  for (let index = 0; index < rest.length; index++) {
    const key = rest[index]!
    if (key === '--json') continue
    if (key === '--apply') {if (apply) throw Error('duplicate --apply'); apply = true;continue}
    if (!key.startsWith('--')) {positional.push(key);continue}
    if (!['--workspace','--intake-cli'].includes(key) || options.has(key)) throw Error('unknown or duplicate maintenance option: ' + key)
    const value = rest[++index];if (!value || value.startsWith('--')) throw Error(key + ' requires a value');options.set(key,value)
  }
  const required = (key: string): string => {const value = options.get(key);if (!value) throw Error('requires ' + key);return value}
  if (action === 'recover') {
    if (!apply || positional.length) throw Error('recover requires --apply and --workspace')
    const intakeCli = options.get('--intake-cli')
    if (!intakeCli) throw Error('recover requires --intake-cli pointing at the original intake CLI')
    const entry = resolve(intakeCli)
    try {await access(entry)} catch {throw Error('original intake CLI not found at --intake-cli')}
    const outcome = await run([process.execPath,entry,'recover','--workspace',required('--workspace')],{cwd:process.cwd(),timeoutMs:300000,maxOutputBytes:64*1024*1024})
    process.stdout.write(outcome.stdout);process.stderr.write(outcome.stderr);process.exitCode=outcome.exitCode;return
  }
  throw Error('unknown maintenance operation')
}

/** 数据：新增操作回执；算法：仅把实际用户集合登记成功且有 Entry ID 的结果判为完成。 */
export function entryAddResult(raw: unknown): Record<string, unknown> & {completed: boolean} {
  const result = raw as Record<string, unknown>, draft = result.draft as Record<string, unknown> | undefined
  const local = (draft ? draft.localInventory : Object.hasOwn(result, 'localInventory') ? result.localInventory : result) as {status?: string; entryIds?: unknown[]} | undefined
  const completed = draft?.status === 'produced' && local?.status === 'added' && Array.isArray(local.entryIds) && local.entryIds.length > 0 && local.entryIds.every(id => typeof id === 'string')
  const next = typeof result.next === 'string' ? result.next : completed ? '添加完成，Entry 已写入用户集合。' : local && 'next' in local && typeof local.next === 'string' ? local.next : '添加尚未完成；审阅草稿后使用 --accept 确认，或 --feedback 提出修改。'
  const reused = completed && !!local && 'reusedEntryIds' in local && Array.isArray(local.reusedEntryIds) && local.reusedEntryIds.length > 0
  const added = completed && (!local || !('addedEntryIds' in local) || Array.isArray(local.addedEntryIds) && local.addedEntryIds.length > 0)
  return {...result, completed, added, reused, next}
}

// The catalog snapshot establishes identity. Online builds must also observe the selected runtime.
export async function verifyReuse(id: string, rounds: number, offline = false) {
  if (offline || process.env.DSH_MED_OFFLINE === '1') {
    return {passed:true, verification:{source:'catalog' as const, actualRechecks:0, failures:[] as string[]}}
  }
  const {verifyOfficialCatalogEntries, runEntryChecks} = await import('../install/install-verify-cli.js')
  const result = await verifyWithRecovery(rounds, async () => {
    if (id.includes(':user/added/')) {
      const checked = await runEntryChecks([id])
      return {passed:checked.ready && checked.checks[0]?.trust === 'formal', missingResources:checked.checks[0]?.missingResources ?? [], reason:checked.interrupted[0]?.reason || checked.checks[0]?.check.reason}
    }
    const checked = await verifyOfficialCatalogEntries([id], {installOnly:false, diagnostic:false})
    const row = checked.checks[0]
    return {missingResources:row?.missingResources ?? [], passed:checked.passed && row?.effectiveTrust === 'formal' && completedReuse(row.stageSummary), stages:row?.stageSummary,
      reason:checked.interrupted[0]?.reason || (row?.qa as {error?:string} | undefined)?.error ||
        (row?.stageSummary.stage2_probe === 'requires-credentials' ? '缺少必要配置，启动验证尚未完成' : undefined)}
  }, result => result.passed ? undefined : result.missingResources.length ? '待补齐必需资源' :
    result.reason || '复用组件安装或启动检查未通过')
  return {passed:result.value.passed, ...(result.value.missingResources.length ? {missingResources:result.value.missingResources} : {}), verification:{source:'installation' as const,
    actualRechecks:result.actualRechecks, failures:result.failures,
    ...('stages' in result.value && result.value.stages ? {stages:result.value.stages} : {})}}
}

/** 数据：已生成的组件回执和冻结材料；算法：只追加本地用户集合，登记失败保留明确状态，重试登记不重复生成。 */
export async function registerProducedEntries(receipt: unknown, materials?: unknown, origin: UserEntry['origin'] = 'paper', admissionChecks?: Buffer | Map<string, Buffer>, rounds = 0, offline = false) {
  try {
    const reuse = (receipt as {reuseEntryIds?: unknown})?.reuseEntryIds
    if (reuse !== undefined) {
      const entries = (receipt as {entries?: Array<{route?: string; composition?: {question?: string; steps?: Array<{entryId:string}>}}>}).entries
      if (!Array.isArray(reuse) || reuse.length !== 1 || typeof reuse[0] !== 'string' || entries?.length !== 1 || entries[0]?.route !== 'existing' || entries[0].composition?.steps?.length !== 1 || entries[0].composition.steps[0]?.entryId !== reuse[0]) throw Error('invalid reuse receipt')
      await (await import('./entry-compose.js')).assertAutomaticCompositionCurrent(entries[0].composition.question!,receipt)
      const snapshot = await (await import('../search/search-cli.js')).loadSearchSnapshot()
      if (!snapshot.entries.some(entry => entry.id === reuse[0] && entry.trust === 'formal' && entry.searchable && !entry.planned)) throw Error('reused Entry is no longer searchable Formal')
      await snapshot.assertCurrent()
      const checked = await verifyReuse(reuse[0], rounds, offline)
      const {passed, verification} = checked
      if ('missingResources' in checked && checked.missingResources?.length) {
        return {status:'registration-blocked' as const, reason:resourceHint(checked.missingResources),
          next:'补齐配置后重验原条目。', missingResources:checked.missingResources}
      }
      if (!passed) throw Error(verification.failures.at(-1))
      return {status:'added',verification,entryIds:reuse as string[],addedEntryIds:[] as string[],reusedEntryIds:reuse as string[],installationChecks:[],digest:snapshot.snapshotId}
    }
    const rows = (receipt as {entries?: unknown[]})?.entries, needsRelations = Array.isArray(rows) && rows.some(row => row && typeof row === 'object' && Array.isArray((row as {relations?: unknown}).relations) && ((row as {relations: unknown[]}).relations.length > 0))
    const registry = needsRelations ? await (await import('../../core/catalog/cli-inventory.js')).loadCliCapabilityRegistry() : undefined
    const added = await addUserEntries(receipt, {apply: true, origin, materials, ...(registry ? {registry} : {})})
    try {
      const installationChecks = []
      for (const id of added.entryIds) {
        const checks = admissionChecks instanceof Map ? admissionChecks.get(id) : admissionChecks
        if (admissionChecks instanceof Map && !checks) continue
        // Plugins consume the same budget in repairPaperPlugin against their frozen host checks.
        const limit = id.startsWith('dsh-plugin:') ? 0 : rounds
        const result = await verifyWithRecovery(limit, async round => {
          const [row] = await checkUserEntryInstallations([id], undefined, undefined,
            {...(checks ? {checks} : {}), force:round > 0, reuseFailed:!checks && !rounds})
          if (!row) throw Error('missing installation check ' + id)
          return row
        }, row => row.check.status === 'passed' ? undefined : row.missingResources?.length ? '待补齐必需资源' : row.check.reason)
        installationChecks.push({...result.value, actualRechecks:result.actualRechecks, failures:result.failures})
      }
      return {...added, installationChecks}
    } catch (error) {
      return {...added, verificationError: '安装检查未完成：' + installationDiagnostic(error) + '。Entry 保留原状态，恢复本草稿重试检查，不重复生成。'}
    }
  }
  catch (error) {return {status: 'registration-blocked', reason: error instanceof Error ? error.message : String(error), next: '保留原回执，恢复添加会话查看原因并改进；不要重复生成。'}}
}
