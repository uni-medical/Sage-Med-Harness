// LOCKED: false
import assert from 'node:assert/strict'
import {parseDocument} from 'yaml'
import {join, resolve} from 'node:path'
import {mkdir} from 'node:fs/promises'
import {randomUUID, createHash} from 'node:crypto'
import {readIntakeFile, assertIntakePath} from '../../core/shared/fs-lock.js'
import {reserveBatchCall,ProviderQuotaPause,ProviderAuthPause,requireModelKey,type ProviderStop} from './batch-quota.js'
import {atomicWrite, harnessStoreRoot} from './store.js'
import {identifier, object, parseUnambiguousJson, text} from './manifest.js'

export interface HarnessSettings {schemaVersion: 1; runtime: string; home: string; profile: string; baseUrl: string; model: string; keyEnv: string; maxTokens: number; contextWindow?: number; timeoutMs: number}

/** A different model may review an earlier failure on the same named deployment. */
export function sameDshDeployment(before:HarnessSettings,after:HarnessSettings) {
  return before.profile===after.profile&&before.baseUrl===after.baseUrl&&before.runtime===after.runtime&&
    before.keyEnv===after.keyEnv&&before.home===after.home
}

/** 数据：部署配置；算法：保存环境变量名，不接收或保存密钥值。 */
export function parseSettings(value: unknown): HarnessSettings {
  const s = object(value, ['schemaVersion', 'runtime', 'home', 'profile', 'baseUrl', 'model', 'keyEnv', 'maxTokens', 'contextWindow', 'timeoutMs'])
  assert(s.schemaVersion === 1, 'invalid settings version')
  for (const key of ['runtime', 'home']) assert(resolve(text(s[key], key, 4000)) === s[key], key + ' must be absolute')
  identifier(s.profile); text(s.model, 'model', 200)
  const url = new URL(text(s.baseUrl, 'base URL', 2000))
  assert(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'invalid model URL')
  assert(typeof s.keyEnv === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(s.keyEnv), 'keyEnv must be an environment variable name')
  assert(Number.isSafeInteger(s.maxTokens) && Number(s.maxTokens) >= 256 && Number(s.maxTokens) <= 393216, 'invalid maxTokens: expected 256..393216')
  if (s.contextWindow !== undefined) assert(Number.isSafeInteger(s.contextWindow) && Number(s.contextWindow) > Number(s.maxTokens)
    && Number(s.contextWindow) <= 16_777_216, 'invalid contextWindow: must exceed maxTokens')
  assert(Number.isSafeInteger(s.timeoutMs) && (s.timeoutMs === 0 || Number(s.timeoutMs) >= 1000 && Number(s.timeoutMs) <= 3600000), 'invalid timeoutMs: use 0 for unlimited')
  return s as unknown as HarnessSettings
}
/** 数据：统一目录；算法：读取有界无密钥部署配置。 */
export async function loadOptionalSettings(root?: string): Promise<HarnessSettings | undefined> {
  const bytes = await readIntakeFile(join(harnessStoreRoot(root), '_settings.json'), true, 16000)
  if (bytes === undefined) return
  const settings = parseSettings(JSON.parse(bytes.toString('utf8')))
  if (settings.contextWindow !== undefined) return settings
  // Older stores cannot persist a separate context window. Only inherit limits from the exact configured model.
  const patch = await readIntakeFile(join(settings.home, 'profiles', settings.profile, 'cordis.patch.yml'), true, 2 * 1024 * 1024)
  if (!patch) return settings
  const doc = parseDocument(patch.toString('utf8'))
  if (doc.errors.length) return settings
  const rows: unknown = doc.toJS({maxAliasCount: 100})
  if (!Array.isArray(rows)) return settings
  const provider = rows.find(row => row?.id === 'llm-pi-ai')?.config?.providers?.['medical-model']
  if (provider?.baseURL !== settings.baseUrl || provider.apiKeyEnv !== settings.keyEnv || !Array.isArray(provider.models)) return settings
  const model = provider.models.find((m: {id?: unknown} | null) => m?.id === settings.model)
  if (!model || model.contextWindow === undefined || model.maxTokens === undefined) return settings
  // Preserve the shape and digest of stores whose profile still uses the generated default.
  if (model.contextWindow === Math.max(131072, settings.maxTokens * 2) && model.maxTokens === settings.maxTokens) return settings
  return parseSettings({...settings, contextWindow: model.contextWindow, maxTokens: model.maxTokens})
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
const maximumModelBytes = 16 * 1024 * 1024

let activeModelCalls = 0
const modelWaitQueue: Array<() => void> = []
export function maxConcurrentModelCalls(): number {
  const raw = Number(process.env.DSH_MED_MODEL_CONCURRENCY)
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 32 ? raw : 4
}
async function withModelConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
  const limit = maxConcurrentModelCalls()
  if (activeModelCalls >= limit) await new Promise<void>(resolveSlot => modelWaitQueue.push(resolveSlot))
  activeModelCalls++
  try {return await fn()}
  finally {
    activeModelCalls--
    modelWaitQueue.shift()?.()
  }
}

// Parallel extraction and assessment batches draw from the same deployment quota.
// Only keep the retry time, never the credential value or response body.
const retryAt = new Map<string,number>()
async function waitForQuota(scope: string, deadline: number | null) {
  while (retryAt.has(scope)) {
    const until = retryAt.get(scope)!
    const wait = until - Date.now()
    if (wait <= 0) {retryAt.delete(scope); return}
    if (deadline !== null && until >= deadline) throw new Error('model request failed with HTTP 429: retry exceeds request deadline')
    await new Promise(resolveDelay=>setTimeout(resolveDelay,wait))
  }
}

function parseRetryDelayMs(headers: Headers, attempt: number): number {
  const retryAfter = headers.get('retry-after')?.trim()
  if (retryAfter) {
    const secs = Number(retryAfter)
    if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 90_000)
    const dateMs = Date.parse(retryAfter)
    if (Number.isFinite(dateMs) && dateMs > Date.now()) return Math.min(dateMs - Date.now(), 90_000)
  }
  for (const h of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset']) {
    const val = headers.get(h)?.trim()
    if (!val) continue
    const secs = Number(val.replace(/s$/i, ''))
    if (Number.isFinite(secs) && secs > 0 && secs <= 300) return Math.min(secs * 1000, 90_000)
  }
  const base = Math.min(2000 * 2 ** Math.min(attempt - 1, 5), 60_000)
  return Math.round(base * (0.75 + Math.random() * 0.5))
}

/** 从服务端 HTTP 400/422 错误文本中识别 max_tokens / 上下文窗口超限并自动下调输出预算，使大默认 maxTokens 跨不同模型服务端普适可用。 */
export function negotiateSmallerMaxTokens(status: number, errorBody: string, currentMaxTokens: number): number | undefined {
  if ((status !== 400 && status !== 422) || currentMaxTokens <= 4096) return undefined
  if (!/max_tokens|max_completion_tokens|maximum context length|context_length|output.?token|completion.?token/i.test(errorBody)) return undefined
  const ctxMatch = /maximum context length is (\d+)[^\d]+(?:\d+[^\d]+)?(\d+)\s+in the messages/i.exec(errorBody)
  if (ctxMatch?.[1] && ctxMatch?.[2]) {
    const avail = Number(ctxMatch[1]) - Number(ctxMatch[2]) - 512
    if (avail >= 2048 && avail < currentMaxTokens) return avail
  }
  const rangeMatch = /(?:<=?|at most|maximum[^\d]{0,20}|between\s+\d+\s+and)\s*(\d{3,7})/i.exec(errorBody)
  if (rangeMatch?.[1]) {
    const cap = Number(rangeMatch[1])
    if (Number.isSafeInteger(cap) && cap >= 1024 && cap < currentMaxTokens) return cap
  }
  return Math.max(4096, Math.floor(currentMaxTokens / 2))
}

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

export interface ModelCallOptions {temperature?: number; enableThinking?: boolean}

// A 429 can be either a temporary rate limit or a depleted allowance.
// Only structured provider codes can turn backoff into a quota stop.
function providerStop(status:number,body:string):ProviderStop {
  if(status===401)return 'auth'
  if(![402,403,429].includes(status) || body.length>65536)return false
  try {
    const packet=object(parseUnambiguousJson(body))
    const failure=packet.error===undefined ? packet : object(packet.error)
    const codes=[failure.code,failure.type].filter((v):v is string=>typeof v==='string' && v.length<=80)
    if(codes.some(code=>/^(?:invalid_api_key|authentication_error)$/i.test(code)))return 'auth'
    return codes.some(code=>/^(?:(?:key_|account_)?quota_(?:exhausted|exceeded)|insufficient_(?:quota|balance)|billing_hard_limit_reached)$/i.test(code))
  } catch {return false}
}

export async function callHarnessModel(prompt: string, settings: HarnessSettings, root?: string, callOptions?: ModelCallOptions): Promise<{content: string; usage: ModelUsage}> {
  const key=await requireModelKey(settings.keyEnv)
  const temperature = callOptions?.temperature ?? 0
  assert(typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 1.5, 'invalid model temperature')
  const timeout = effectiveHarnessTimeout(settings.timeoutMs)
  const deadline = timeout === 0 ? null : Date.now() + timeout
  const endpoint = settings.baseUrl.replace(/\/$/, '') + '/chat/completions'
  const quota = JSON.stringify([endpoint,settings.model,settings.keyEnv])
  const isDeepseek = /^deepseek/i.test(settings.model)
  const retryableStatuses = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524])
  // 12 次带随机抖动的指数退避（总容忍窗口约 6–8 分钟），彻底吸收并发批跑时的分钟级 RPM/TPM 限流与网关瞬断。
  const maxAttempts = 12
  return withModelConcurrencySlot(async () => {
    let effectiveMaxTokens = settings.maxTokens
    let useThinking = Boolean(callOptions?.enableThinking)
    let response!: Response
    let rawBody = ''
    const perAttemptCapMs = 300_000
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (retryAt.has(quota)) await waitForQuota(quota,deadline)
      const batch = process.env.DSH_MED_BATCH_QUOTA_DIR
      const release = batch ? await reserveBatchCall(batch,deadline) : undefined
      const remaining = deadline === null ? perAttemptCapMs : deadline - Date.now()
      if (remaining <= 0) {
        await release?.(0)
        throw new Error('The operation was aborted due to timeout')
      }
      const attemptTimeoutMs = Math.min(remaining, perAttemptCapMs)
      const thinkingPatch = isDeepseek && !useThinking ? {thinking: {type: 'disabled'}} : {}
      const payload = JSON.stringify({model: settings.model, messages: [{role: 'user', content: prompt}], temperature, max_tokens: effectiveMaxTokens, stream: false, ...thinkingPatch})
      try {
        response = await fetch(endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(attemptTimeoutMs), headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key}, body: payload})
        if (response.ok) {
          rawBody = await readModelResponse(response)
        }
      } catch (fetchError) {
        await release?.(0)
        const overallExpired = deadline !== null && Date.now() >= deadline - 50
        if (overallExpired || attempt === maxAttempts) throw fetchError
        // 超长上下文开启深度思考在非流式网关易触发反向代理空闲读超时；自动降级关闭思考以在 60-90s 内快速收敛。
        if (useThinking) useThinking = false
        const backoffMs = Math.round(Math.min(2000 * 2 ** Math.min(attempt - 1, 5), 45_000) * (0.75 + Math.random() * 0.5))
        if (deadline !== null && Date.now() + backoffMs >= deadline) throw fetchError
        await new Promise(resolveDelay => setTimeout(resolveDelay, backoffMs))
        continue
      }
      const errSnippet = response.ok ? '' : await readModelResponse(response).catch(() => '')
      const stop=providerStop(response.status,errSnippet)
      const until = !stop && response.status === 429 ? Date.now() + parseRetryDelayMs(response.headers,attempt) : 0
      if (release) {
        let usage
        try {if (response.ok) usage = JSON.parse(rawBody)?.usage}
        finally {await release(until,usage,stop)}
      }
      if (response.ok) break
      if(stop==='auth')throw new ProviderAuthPause()
      if(stop)throw new ProviderQuotaPause()
      if (useThinking && [408, 502, 504, 524].includes(response.status)) useThinking = false
      const smaller = negotiateSmallerMaxTokens(response.status, errSnippet, effectiveMaxTokens)
      if (smaller !== undefined && attempt < maxAttempts) {
        effectiveMaxTokens = smaller
        continue
      }
      if (response.status === 429) {
        const now = Date.now()
        for (const [scope,until] of retryAt) if (until<=now) retryAt.delete(scope)
        retryAt.set(quota,Math.max(until,retryAt.get(quota) ?? 0))
        if (attempt < maxAttempts && (deadline === null || until < deadline)) continue
      }
      if (!retryableStatuses.has(response.status) || response.status === 429 || attempt === maxAttempts) {
        assert(response.ok, 'model request failed with HTTP ' + response.status + (errSnippet ? ': ' + errSnippet.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\u0000-\u001f]/g, ' ').slice(0, 240) : ''))
      }
      const backoffMs = parseRetryDelayMs(response.headers, attempt)
      if (deadline !== null && Date.now() + backoffMs >= deadline) break
      await new Promise(resolveDelay => setTimeout(resolveDelay, backoffMs))
    }
    assert(response.ok, 'model request failed with HTTP ' + response.status)
    const data = JSON.parse(rawBody), choice = data.choices?.[0], content = choice?.message?.content
    const u = object(data.usage)
    for (const keyName of ['prompt_tokens', 'completion_tokens', 'total_tokens']) assert(Number.isSafeInteger(u[keyName]) && Number(u[keyName]) >= 0, 'model omitted actual token usage')
    const cached = data.usage.prompt_tokens_details?.cached_tokens ?? data.usage.prompt_cache_hit_tokens
    const inputTokens = Number(u.prompt_tokens)
    const cachedInputTokens = Number.isSafeInteger(cached) && cached >= 0 && cached <= inputTokens ? Number(cached) : null
    const usage = {inputTokens, outputTokens: Number(u.completion_tokens), totalTokens: Number(u.total_tokens), cachedInputTokens}
    const directory = join(harnessStoreRoot(root), '_model-calls'); await assertIntakePath(directory); await mkdir(directory, {recursive: true})
    const finishReason = choice?.finish_reason
    await atomicWrite(join(directory, randomUUID() + '.json'), JSON.stringify({model: settings.model, promptDigest: createHash('sha256').update(prompt).digest('hex'), maxTokensRequested: effectiveMaxTokens, usage, finishReason, content: content ?? null, reasoningCharacters: choice?.message?.reasoning_content?.length ?? 0, createdAt: new Date().toISOString()}, null, 2) + '\n')
    assert(!['length', 'content_filter', 'tool_calls', 'function_call'].includes(finishReason), 'model did not complete the requested text (' + finishReason + '); response and usage are saved in _model-calls')
    assert(typeof content === 'string' && content.trim(), 'model returned no content; finish reason: ' + finishReason + '. Actual usage is saved in _model-calls')
    text(content, 'model content', 12 * 1024 * 1024)
    return {content, usage}
  })
}
