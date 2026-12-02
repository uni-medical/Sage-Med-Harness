// LOCKED: false
import assert from 'node:assert/strict'
import {homedir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {mkdir, rename, unlink, writeFile} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {assertIntakePath, readIntakeFile, withIntakeFileLock} from '../entry/entry-intake-state.js'

export interface ApiProfile {baseUrl: string; keyEnv: string | null}
interface ApiConfiguration {_locked: boolean; schemaVersion: 1; apis: Record<string, ApiProfile>}
export const apiHelp = `dsh-med API 工具：归入编辑、读取、运行三类（只保存环境变量名，不保存密钥）
  dsh-med metaharness edit api configure NAME --base-url URL [--key-env ENV_NAME | --public]
  dsh-med inspect --api [NAME] [--json]
  dsh-med metaharness edit api remove NAME
  dsh-med run api NAME --path PATH [--method GET|POST] [--query JSON] [--input FILE]
配置默认存于用户目录 ~/.config/dsh-med/apis.json，DSH_MED_API_CONFIG 可覆盖。
`
/** 数据：配置位置；算法：使用用户配置目录，避免把个人 API 配置写入仓库。 */
export function apiConfigurationPath(): string {return resolve(process.env.DSH_MED_API_CONFIG ?? join(homedir(), '.config/dsh-med/apis.json'))}
/** 数据：API 标识；算法：约束为可直接传给 CLI 的固定名字，拒绝原型键。 */
function apiName(value: string): string {assert(/^[a-z][a-z0-9-]{0,63}$/.test(value) && !['constructor', 'prototype'].includes(value), 'invalid API name'); return value}
/** 数据：公开服务地址和密钥引用；算法：拒绝 URL 内凭据、明文密钥字段和非 HTTPS 公网地址。 */
export function parseApiProfile(raw: unknown): ApiProfile {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid API profile')
  const row = raw as Record<string, unknown>
  assert(Object.keys(row).every(k => ['baseUrl', 'keyEnv'].includes(k)) && typeof row.baseUrl === 'string', 'API accepts only baseUrl and keyEnv')
  const url = new URL(row.baseUrl)
  assert(!url.username && !url.password && !url.search && !url.hash && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)), 'API requires HTTPS or loopback HTTP without credentials')
  assert(row.keyEnv === null || typeof row.keyEnv === 'string' && /^[A-Z][A-Z0-9_]*$/.test(row.keyEnv), 'invalid API key environment reference')
  return {baseUrl: url.href.replace(/\/$/, ''), keyEnv: row.keyEnv as string | null}
}
/** 数据：个人 API 配置；算法：有界读取、拒绝链接与未知结构，状态仅检查凭据是否存在。 */
async function loadConfiguration(): Promise<ApiConfiguration> {
  const bytes = await readIntakeFile(apiConfigurationPath(), true, 1024 * 1024)
  if (!bytes) return {_locked: false, schemaVersion: 1, apis: {}}
  const raw = JSON.parse(bytes.toString('utf8')) as ApiConfiguration
  assert(raw && typeof raw._locked === 'boolean' && raw.schemaVersion === 1 && raw.apis && typeof raw.apis === 'object' && !Array.isArray(raw.apis), 'invalid API configuration')
  for (const [name, value] of Object.entries(raw.apis)) {apiName(name); raw.apis[name] = parseApiProfile(value)}
  return raw
}
/** 数据：API 名称；算法：读取明确配置，不返回或保存密钥。 */
export async function loadApiProfile(name: string): Promise<ApiProfile> {
  const config = await loadConfiguration(); apiName(name)
  assert(Object.hasOwn(config.apis, name), 'API 未配置；运行 dsh-med metaharness edit api configure ' + name + ' --base-url URL --key-env ENV_NAME（公开 API 用 --public）')
  return config.apis[name]!
}
/** 数据：API 名称与配置变更；算法：互斥下原子写入，保持个人文件权限和锁定状态。 */
export async function configureApi(name: string, profile: ApiProfile | null): Promise<void> {
  apiName(name); if (profile) profile = parseApiProfile(profile)
  const path = apiConfigurationPath(); await assertIntakePath(path); await mkdir(dirname(path), {recursive: true, mode: 0o700})
  await withIntakeFileLock(path + '.lock', async () => {
    const current = await loadConfiguration(); assert(current._locked === false, 'API configuration is LOCKED')
    if (profile) current.apis[name] = profile; else delete current.apis[name]
    const temporary = path + '.' + randomUUID() + '.tmp'
    try {await writeFile(temporary, JSON.stringify(current, null, 2) + '\n', {flag: 'wx', mode: 0o600}); await rename(temporary, path)}
    finally {await unlink(temporary).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})}
  })
}
/** 数据：已配置服务、固定相对路径及 JSON 参数；算法：限制在配置的 URL 前缀内，运行时读取凭据，拒绝跳转且不输出认证头。 */
export async function requestConfiguredApi(name: string, options: {path: string; method?: string; query?: Record<string, unknown>; input?: unknown; signal?: AbortSignal}): Promise<unknown> {
  const profile = await loadApiProfile(name), base = new URL(profile.baseUrl + '/')
  assert(options.path && !options.path.includes('\\') && !options.path.startsWith('//') && !/^[a-z][a-z0-9+.-]*:/i.test(options.path), 'API path must be relative')
  const decoded = decodeURIComponent(options.path)
  assert(!decoded.includes('\\') && !decoded.startsWith('//') && !decoded.split('/').includes('..'), 'API path escapes configured base URL')
  const url = new URL(options.path.replace(/^\//, ''), base)
  assert(url.origin === base.origin && url.pathname.startsWith(base.pathname) && !url.hash && !url.username && !url.password, 'API path escapes configured base URL')
  for (const [key, value] of Object.entries(options.query ?? {})) {assert(['string', 'number', 'boolean'].includes(typeof value), 'API query values must be scalar'); url.searchParams.set(key, String(value))}
  const method = options.method ?? 'GET'; assert(['GET', 'POST'].includes(method), 'API method must be GET or POST')
  assert(method === 'POST' || options.input === undefined, 'GET does not accept a body')
  const key = profile.keyEnv ? process.env[profile.keyEnv] : undefined
  assert(!key || !/[\r\n]/.test(key), 'API credential contains invalid control characters')
  assert(!profile.keyEnv || key, 'API 凭据未配置：请设置环境变量 ' + profile.keyEnv)
  const {fetch: apiFetch, EnvHttpProxyAgent} = await import('undici')
  const dispatcher = new EnvHttpProxyAgent({noProxy: '127.0.0.1,localhost,::1,' + (process.env.no_proxy ?? process.env.NO_PROXY ?? '')})
  try {
    const response = await apiFetch(url, {method, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(300_000), headers: {'accept': 'application/json', ...(method === 'POST' ? {'content-type': 'application/json'} : {}), ...(key ? {authorization: 'Bearer ' + key} : {})}, ...(options.input !== undefined ? {body: JSON.stringify(options.input)} : {}), dispatcher})
    assert(response.ok && response.body, 'API HTTP ' + response.status)
    const chunks: Uint8Array[] = []; let length = 0
    for await (const chunk of response.body) {length += chunk.length; assert(length <= 16 * 1024 * 1024, 'API response exceeds 16 MiB'); chunks.push(chunk)}
    const body = Buffer.concat(chunks).toString('utf8'); return JSON.parse(body)
  } finally {await dispatcher.destroy()}
}
/** 数据：api CLI 参数；算法：配置、查询和调用共用验证，只有显式 request 才向外部 API 发请求。 */
export async function apiCommand(args: string[]): Promise<void> {
  if (!args.length || args.includes('--help') || args.includes('-h')) {process.stdout.write(apiHelp); return}
  const [action, ...rest] = args, values = new Map<string, string>(), positional: string[] = []; let json = false, publicApi = false
  for (let n = 0; n < rest.length; n++) {
    const item = rest[n]!
    if (item === '--json') {json = true; continue}
    if (item === '--public') {publicApi = true; continue}
    if (!item.startsWith('--')) {positional.push(item); continue}
    assert(['--base-url', '--key-env', '--path', '--method', '--query', '--input'].includes(item) && !values.has(item), 'unknown or duplicate api option')
    const value = rest[++n]; assert(value && !value.startsWith('--'), item + ' requires a value'); values.set(item, value)
  }
  const allowed = (keys: string[]) => {for (const key of values.keys()) assert(keys.includes(key), action + ' does not accept ' + key)}
  assert(['configure', 'status', 'remove', 'request'].includes(action!), 'api requires configure, status, remove or request')
  assert(positional.length === 1 || action === 'status' && positional.length === 0, 'provide one API name')
  const name = positional[0]
  if (action === 'configure' || action === 'remove') assert(!json, 'API 配置操作不接受 --json；只需提供配置参数')
  if (action === 'configure') {
    allowed(['--base-url', '--key-env']); assert(values.has('--base-url') && (publicApi !== values.has('--key-env')), 'configure requires --base-url and either --key-env or --public')
    await configureApi(name!, {baseUrl: values.get('--base-url')!, keyEnv: values.get('--key-env') ?? null})
    process.stdout.write('API 配置已保存：' + name + '；未保存密钥。\n'); return
  }
  assert(!publicApi, '--public is only for configure')
  if (action === 'remove') {allowed([]); await configureApi(name!, null); process.stdout.write('API 配置已删除：' + name + '\n'); return}
  if (action === 'request') {
    allowed(['--path', '--method', '--query', '--input']); assert(values.has('--path'), 'request requires --path')
    const query: unknown = values.has('--query') ? JSON.parse(values.get('--query')!) : {}
    assert(query && typeof query === 'object' && !Array.isArray(query), 'API query must be an object')
    const input: unknown = values.has('--input') ? JSON.parse((await readIntakeFile(resolve(values.get('--input')!), false, 8 * 1024 * 1024))!.toString('utf8')) : undefined
    const result = await requestConfiguredApi(name!, {path: values.get('--path')!, method: values.get('--method') ?? 'GET', query: query as Record<string, unknown>, ...(input !== undefined ? {input} : {})})
    process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return
  }
  allowed([]); const config = await loadConfiguration()
  if (name) {apiName(name); assert(Object.hasOwn(config.apis, name), 'API 未配置：' + name)}
  const profiles = Object.entries(config.apis).filter(([id]) => !name || id === name).map(([id, profile]) => ({name: id, ...profile, ready: !profile.keyEnv || !!process.env[profile.keyEnv]}))
  process.stdout.write(json ? JSON.stringify({apis: profiles}, null, 2) + '\n' : profiles.map(p => p.name + '：' + (p.ready ? '已配置' : '待设置 ' + p.keyEnv) + ' · ' + p.baseUrl).join('\n') + '\n')
}
