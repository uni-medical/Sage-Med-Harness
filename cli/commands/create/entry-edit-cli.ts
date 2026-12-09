// LOCKED: false
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {access} from 'node:fs/promises'
import {editEntry, parseEntryEditPatch} from '../../core/catalog/entry-edit-policy.js'
import {run} from '../../core/shared/process.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'
import {addUserEntries, type UserEntry} from '../../core/catalog/user-inventory.js'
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
/** 数据：原 API 地址；算法：统一验证预览和提交的服务地址，不发送请求。 */
export function originalEntryApiUrl(base: string): URL {
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/' || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw Error('Entry API requires an HTTPS origin or loopback HTTP origin without embedded credentials')
  return url
}

/** 数据：原 HTTP API 地址与显式请求；算法：复用 produce/promote/available 协议，不复制生产和准入逻辑。 */
export async function callOriginalEntryApi(base: string, action: 'produce' | 'promote' | 'available' | 'research', input?: unknown, token?: string): Promise<unknown> {
  const url = originalEntryApiUrl(base)
  url.pathname = '/entries/' + action
  let response: Response
  // 数据：研究之间可能有较长的本地检索；算法：请求完成即关闭连接，避免同步检索后复用已过期的空闲连接，不自动重发生产。
  try {response = await fetch(url, {method: action === 'available' ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000), headers: {'content-type': 'application/json', connection: 'close', ...(token ? {authorization: 'Bearer ' + token} : {})}, ...(action === 'available' ? {} : {body: JSON.stringify(action === 'produce' || action === 'research' ? {input} : {stable_id: input})})})}
  catch (error) {
    const details: string[] = []
    for (let current = error, depth = 0; current instanceof Error && depth < 4; current = current.cause, depth++) details.push(((current as Error & {code?: string}).code ?? current.name) + ': ' + current.message)
    const message = details.join('；').replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\x00-\x1f]/g, ' ').slice(0, 1000)
    throw new Error('Entry 服务连接失败（' + url.origin + '，' + action + '）：' + message, {cause: error})
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as {error?: string}
    throw Error('Entry API HTTP ' + response.status + (typeof detail.error === 'string' ? ': ' + detail.error.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\x00-\x1f]/g, ' ').slice(0, 400) : ''))
  }
  const text = await response.text()
  if (text.length > 16 * 1024 * 1024) throw Error('Entry API response exceeds 16 MiB')
  let value: unknown
  try {value = JSON.parse(text)} catch {throw new Error('Entry 服务返回非 JSON（' + action + '，HTTP ' + response.status + '）')}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid Entry API response')
  return value
}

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

/** 数据：catalog 维护参数；算法：仅转发晋级与恢复，不承接日常编辑。 */
export async function entryMaintenanceCommand(args: string[]): Promise<void> {
  const [action,...rest] = args, options = new Map<string,string>(), positional: string[] = []; let apply = false
  for (let index = 0; index < rest.length; index++) {
    const key = rest[index]!
    if (key === '--json') continue
    if (key === '--apply') {if (apply) throw Error('duplicate --apply'); apply = true;continue}
    if (!key.startsWith('--')) {positional.push(key);continue}
    if (!['--workspace','--intake-cli','--api-url','--token-env','--id'].includes(key) || options.has(key)) throw Error('unknown or duplicate maintenance option: ' + key)
    const value = rest[++index];if (!value || value.startsWith('--')) throw Error(key + ' requires a value');options.set(key,value)
  }
  const required = (key: string): string => {const value = options.get(key);if (!value) throw Error('requires ' + key);return value}
  const allowed = (keys: string[]) => {for (const key of options.keys()) if (!keys.includes(key)) throw Error(String(action) + ' does not accept ' + key)}
  let result: unknown
  if (action === 'recover') {
    allowed(['--workspace','--intake-cli'])
    if (!apply || positional.length) throw Error('recover requires --apply and --workspace')
    const intakeCli = options.get('--intake-cli')
    if (!intakeCli) throw Error('recover requires --intake-cli pointing at the original intake CLI')
    const entry = resolve(intakeCli)
    try {await access(entry)} catch {throw Error('original intake CLI not found at --intake-cli')}
    const outcome = await run([process.execPath,entry,'recover','--workspace',required('--workspace')],{cwd:process.cwd(),timeoutMs:300000,maxOutputBytes:64*1024*1024})
    process.stdout.write(outcome.stdout);process.stderr.write(outcome.stderr);process.exitCode=outcome.exitCode;return
  }
  if (action === 'promote') {
    allowed(['--api-url','--token-env','--id'])
    if (apply || positional.length) throw Error('API maintenance does not accept --apply or positional values')
    const token = options.get('--token-env')
    if (token && (!/^[A-Z][A-Z0-9_]*$/.test(token) || !process.env[token])) throw Error('token environment reference is invalid or unset')
    result = await callOriginalEntryApi(required('--api-url'),action,required('--id'),token ? process.env[token] : undefined)
  } else throw Error('unknown maintenance operation')
  process.stdout.write(JSON.stringify(result,null,2)+'\n')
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

/** 数据：已返回的生产回执和冻结材料；算法：只追加本地用户集合，登记失败保留明确状态，重试登记不重复调用生产 API。 */
export async function registerProducedEntries(receipt: unknown, materials?: unknown, origin: UserEntry['origin'] = 'production-api', admissionChecks?: Buffer) {
  try {
    const reuse = (receipt as {reuseEntryIds?: unknown})?.reuseEntryIds
    if (reuse !== undefined) {
      const entries = (receipt as {entries?: Array<{route?: string; composition?: {question?: string; steps?: Array<{entryId:string}>}}>}).entries
      if (!Array.isArray(reuse) || reuse.length !== 1 || typeof reuse[0] !== 'string' || entries?.length !== 1 || entries[0]?.route !== 'existing' || entries[0].composition?.steps?.length !== 1 || entries[0].composition.steps[0]?.entryId !== reuse[0]) throw Error('invalid reuse receipt')
      await (await import('./entry-compose.js')).assertAutomaticCompositionCurrent(entries[0].composition.question!,receipt)
      const snapshot = await (await import('../search/search-cli.js')).loadSearchSnapshot()
      if (!snapshot.entries.some(entry => entry.id === reuse[0] && entry.trust === 'formal' && entry.searchable && !entry.planned)) throw Error('reused Entry is no longer searchable Formal')
      await snapshot.assertCurrent()
      return {status:'added',entryIds:reuse as string[],addedEntryIds:[] as string[],reusedEntryIds:reuse as string[],installationChecks:[],digest:snapshot.snapshotId}
    }
    const rows = (receipt as {entries?: unknown[]})?.entries, needsRelations = Array.isArray(rows) && rows.some(row => row && typeof row === 'object' && Array.isArray((row as {relations?: unknown}).relations) && ((row as {relations: unknown[]}).relations.length > 0))
    const registry = needsRelations ? await (await import('../../core/catalog/cli-inventory.js')).loadCliCapabilityRegistry() : undefined
    const added = await addUserEntries(receipt, {apply: true, origin, materials, ...(registry ? {registry} : {})})
    try {
      return {...added, installationChecks: await checkUserEntryInstallations(added.entryIds, undefined, undefined, admissionChecks ? {checks: admissionChecks} : {reuseFailed: true})}
    } catch (error) {
      return {...added, verificationError: '安装检查未完成：' + installationDiagnostic(error) + '。Entry 保留原状态，恢复本草稿重试检查，不重复生成。'}
    }
  }
  catch (error) {return {status: 'registration-blocked', reason: error instanceof Error ? error.message : String(error), next: '保留原回执，恢复添加会话查看原因并改进；不要重复生产请求。'}}
}
