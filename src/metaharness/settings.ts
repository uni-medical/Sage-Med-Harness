// LOCKED: false
import assert from 'node:assert/strict'
import {join, resolve} from 'node:path'
import {mkdir} from 'node:fs/promises'
import {randomUUID, createHash} from 'node:crypto'
import {readIntakeFile, assertIntakePath} from '../entry/entry-intake-state.js'
import {atomicWrite, harnessStoreRoot} from './store.js'
import {identifier, object, text} from './manifest.js'

export interface HarnessSettings {schemaVersion: 1; runtime: string; home: string; profile: string; baseUrl: string; model: string; keyEnv: string; maxTokens: number; timeoutMs: number}
/** 数据：部署配置；算法：保存环境变量名，不接收或保存密钥值。 */
export function parseSettings(value: unknown): HarnessSettings {
  const s = object(value, ['schemaVersion', 'runtime', 'home', 'profile', 'baseUrl', 'model', 'keyEnv', 'maxTokens', 'timeoutMs'])
  assert(s.schemaVersion === 1, 'invalid settings version')
  for (const key of ['runtime', 'home']) assert(resolve(text(s[key], key, 4000)) === s[key], key + ' must be absolute')
  identifier(s.profile); text(s.model, 'model', 200)
  const url = new URL(text(s.baseUrl, 'base URL', 2000))
  assert(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'invalid model URL')
  assert(typeof s.keyEnv === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(s.keyEnv), 'keyEnv must be an environment variable name')
  assert(Number.isSafeInteger(s.maxTokens) && Number(s.maxTokens) >= 256 && Number(s.maxTokens) <= 65536, 'invalid maxTokens')
  assert(Number.isSafeInteger(s.timeoutMs) && (s.timeoutMs === 0 || Number(s.timeoutMs) >= 1000 && Number(s.timeoutMs) <= 3600000), 'invalid timeoutMs: use 0 for unlimited')
  return s as unknown as HarnessSettings
}
/** 数据：统一目录；算法：读取有界无密钥部署配置。 */
export async function loadOptionalSettings(root?: string): Promise<HarnessSettings | undefined> {
  const bytes = await readIntakeFile(join(harnessStoreRoot(root), '_settings.json'), true, 16000)
  return bytes === undefined ? undefined : parseSettings(JSON.parse(bytes.toString('utf8')))
}

export async function loadSettings(root?: string): Promise<HarnessSettings> {
  const settings = await loadOptionalSettings(root)
  if (settings !== undefined) return settings
  const file = join(harnessStoreRoot(root), '_settings.json')
  throw new Error(`Model service is not configured yet (${file} is missing). Natural-language tasks need a model API and a DSH runtime: run "sagemed-cli metaharness setup --runtime DIR --home DIR --profile medical --base-url URL --model NAME --key-env VAR" once. Guide: https://github.com/uni-medical/Sage-Med-Harness/blob/main/docs/metaharness-reference.zh.md#4-配置模型与永久插件`)
}
/** 数据：明确配置；算法：校验后原子持久化。 */
export async function saveSettings(value: HarnessSettings, root?: string) {
  const s = parseSettings(value), dir = harnessStoreRoot(root)
  await assertIntakePath(dir); await mkdir(dir, {recursive: true}); await atomicWrite(join(dir, '_settings.json'), JSON.stringify(s, null, 2) + '\n')
  return s
}
export interface ModelUsage {inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens: number | null}
const maximumModelBytes = 4 * 1024 * 1024

/** 数据：模型响应流；算法：限制实际解压后字节数，越界立即取消读取。 */
async function readModelResponse(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  assert(reader, 'model response body is empty')
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    assert(Number(response.headers.get('content-length')) <= maximumModelBytes, 'model response too large')
    for (;;) {
      const {done, value} = await reader.read()
      if (done) break
      bytes += value.byteLength
      assert(bytes <= maximumModelBytes, 'model response too large')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {reader.releaseLock()}
}

/** 数据：论文生成提示与部署配置；算法：遵守请求时限，0 表示不设定时器，保留实际用量而不记录认证头。 */
export function inheritedTimeoutMs(): number | null {
  const value = process.env.DSH_MED_REMAINING_TIMEOUT_MS
  if (!value || !/^[1-9][0-9]*$/.test(value)) return null
  const ms = Number(value)
  assert(Number.isSafeInteger(ms) && ms <= 2_147_483_647, 'invalid inherited timeout')
  return ms
}

export function effectiveHarnessTimeout(configured: number, inherited = inheritedTimeoutMs()): number {
  return inherited === null ? configured : configured === 0 ? inherited : Math.min(configured, inherited)
}

export async function callHarnessModel(prompt: string, settings: HarnessSettings, root?: string): Promise<{content: string; usage: ModelUsage}> {
  const key = process.env[settings.keyEnv]; assert(key, 'missing model credential environment variable: ' + settings.keyEnv)
  const timeout = effectiveHarnessTimeout(settings.timeoutMs)
  const deadline = timeout === 0 ? null : Date.now() + timeout
  const endpoint = settings.baseUrl.replace(/\/$/, '') + '/chat/completions'
  const payload = JSON.stringify({model: settings.model, messages: [{role: 'user', content: prompt}], temperature: 0, max_tokens: settings.maxTokens, stream: false, .../^deepseek/i.test(settings.model) ? {thinking: {type: 'disabled'}} : {}})
  const retryableStatuses = new Set([429, 502, 503, 504])
  const maxAttempts = 4
  let response!: Response
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remaining = deadline === null ? 0 : deadline - Date.now()
    if (deadline !== null && remaining <= 0) throw new Error('The operation was aborted due to timeout')
    response = await fetch(endpoint, {method: 'POST', redirect: 'error', ...(deadline === null ? {} : {signal: AbortSignal.timeout(remaining)}), headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key}, body: payload})
    if (response.ok) break
    const retryAfterSec = Number(response.headers.get('retry-after'))
    await response.body?.cancel().catch(() => undefined)
    if (!retryableStatuses.has(response.status) || attempt === maxAttempts) break
    const backoffMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 30_000) : Math.min(2000 * 2 ** (attempt - 1), 16_000)
    if (deadline !== null && Date.now() + backoffMs >= deadline) break
    await new Promise(resolveDelay => setTimeout(resolveDelay, backoffMs))
  }
  assert(response.ok, 'model request failed with HTTP ' + response.status)
  const data = JSON.parse(await readModelResponse(response)), choice = data.choices?.[0], content = choice?.message?.content
  const u = object(data.usage)
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) assert(Number.isSafeInteger(u[key]) && Number(u[key]) >= 0, 'model omitted actual token usage')
  const cached = data.usage.prompt_tokens_details?.cached_tokens ?? data.usage.prompt_cache_hit_tokens
  const inputTokens = Number(u.prompt_tokens)
  const cachedInputTokens = Number.isSafeInteger(cached) && cached >= 0 && cached <= inputTokens ? Number(cached) : null
  const usage = {inputTokens, outputTokens: Number(u.completion_tokens), totalTokens: Number(u.total_tokens), cachedInputTokens}
  const directory = join(harnessStoreRoot(root), '_model-calls'); await assertIntakePath(directory); await mkdir(directory, {recursive: true})
  const finishReason = choice?.finish_reason
  await atomicWrite(join(directory, randomUUID() + '.json'), JSON.stringify({model: settings.model, promptDigest: createHash('sha256').update(prompt).digest('hex'), usage, finishReason, content: content ?? null, reasoningCharacters: choice?.message?.reasoning_content?.length ?? 0, createdAt: new Date().toISOString()}, null, 2) + '\n')
  assert(!['length', 'content_filter', 'tool_calls', 'function_call'].includes(finishReason), 'model did not complete the requested text (' + finishReason + '); response and usage are saved in _model-calls')
  assert(typeof content === 'string' && content.trim(), 'model returned no content; finish reason: ' + finishReason + '. Actual usage is saved in _model-calls')
  text(content, 'model content', 3 * 1024 * 1024)
  return {content, usage}
}
