// LOCKED: false
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedText, hash, record, stableJson, type RecordValue } from './data.js';

export const FLASH_ALIAS = 'deepseek-flash';
export const FLASH_VERSION = 'DeepSeek-V4.1-Flash-1017';
export const FLASH_DOCUMENTATION = 'https://api-docs.deepseek.com/quick_start/pricing/';
export interface ModelVersionEvidence { alias: string; version: string; sourceUrl: string; checkedAt: string; documentSha256: string }
export interface ModelIdentity { mode: 'deepseek-api' | 'injected-transport' | 'fixture'; alias: string; versionEvidence: ModelVersionEvidence; thinking: 'disabled'; endpoint?: string; requestModel?: string }
export interface ModelUsage { inputTokens: number; outputTokens: number; totalTokens: number; costUsdUpperBound: number }
export interface ModelReply { value: unknown; returnedModel: string; fingerprint: string | null; usage: ModelUsage; requestDigest: string; outputDigest: string }
export interface ModelToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface ModelMessage { role: 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ModelToolCall[]; tool_call_id?: string }
export interface ModelTool { type: 'function'; function: { name: string; description: string; parameters: RecordValue } }
export interface ModelTurn extends ModelReply { message: ModelMessage; toolCalls: ModelToolCall[] }
export interface ModelClient {
  identity: ModelIdentity;
  complete(phase: string, system: string, input: unknown, budget: RequestBudget, signal?: AbortSignal): Promise<ModelReply>;
  chat?(phase: string, system: string, messages: ModelMessage[], tools: ModelTool[], budget: RequestBudget, signal?: AbortSignal): Promise<ModelTurn>;
}
export interface BudgetLimits { maxRequests: number | null; maxInputTokens: number | null; maxOutputTokens: number; maxTotalTokens: number | null; maxCostUsd: number | null; timeoutMs: number | null }
export const LABEL_BUDGET = Object.freeze({ maxRequests: 4, maxInputTokens: 8000, maxOutputTokens: 2000, maxTotalTokens: 40000, maxCostUsd: 0.025, timeoutMs: 120000 } satisfies BudgetLimits);
export const FLASH_MAX_OUTPUT_TOKENS = 393216;
export const MAX_TIMER_DELAY_MS = 2147483647;

/** 数据：可序列化的本地上限；算法：null明确关闭上限，Infinity只用于内部比较，不写入配置或日志。 */
export function localLimit(value: number | null): number { return value === null ? Infinity : value; }

/** 数据：可选本地期限及父级取消；算法：null不启动定时器，长时限分段计时，结束时释放监听和定时器。 */
export function deadlineSignal(timeoutMs: number | null, ...parents: AbortSignal[]): { signal: AbortSignal; dispose(): void } {
  assert(timeoutMs === null || Number.isSafeInteger(timeoutMs) && timeoutMs > 0, 'Invalid local timeout');
  const controller = new AbortController(), signal = AbortSignal.any([controller.signal, ...parents]);
  const started = Date.now(); let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => { clearTimeout(timer); signal.removeEventListener('abort', dispose); };
  const arm = () => {
    if (signal.aborted || timeoutMs === null) return;
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) { controller.abort(new DOMException('Local deadline exceeded', 'TimeoutError')); return; }
    timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS)); timer.unref();
  };
  signal.addEventListener('abort', dispose, { once: true }); arm();
  return { signal, dispose };
}

/** 数据：当前运行的请求、输出和时间设置；算法：取消累计tokens、费用及输入额度，保留供应商输出最大值检查和实际计量。 */
export function maximumModelBudget(maxOutputTokens = FLASH_MAX_OUTPUT_TOKENS, maxRequests: number | null = null, timeoutMs: number | null = null): BudgetLimits {
  return { maxRequests, maxInputTokens: null, maxOutputTokens, maxTotalTokens: null, maxCostUsd: null, timeoutMs };
}
// 2026-10-20 官方峰时单价，作为费用上界；实际账单由服务端决定。
export const FLASH_PRICE = Object.freeze({ checkedAt: '2026-10-20', sourceUrl: FLASH_DOCUMENTATION, inputPerMillion: 0.3, outputPerMillion: 1.2 });

export class my_logger {
  readonly events: { seq: number; at: string; event: string; data: unknown }[] = [];
  /** 数据：可选独立运行日志；算法：只持久化调用方显式提交的审计数据，不记录密钥或模型内部推理。 */
  constructor(private readonly file?: string) {}
  /** 数据：阶段事件与事实；算法：先保存再递增序列。 */
  record(event: string, data: unknown): void {
    const row = { seq: this.events.length + 1, at: new Date().toISOString(), event, data };
    if (this.file) appendFileSync(this.file, stableJson(row).replace(/\n/g, '') + '\n', { mode: 0o600 });
    this.events.push(structuredClone(row));
  }
}

export class RequestBudget {
  requests = 0;
  inputTokens = 0;
  outputTokens = 0;
  reservedTokens = 0;
  costUsdUpperBound = 0;
  private reservedCost = 0;
  readonly deadline: number;
  /** 数据：本阶段硬上限和可选任务总预算；算法：局部与父级预算同时生效。 */
  constructor(readonly limits: BudgetLimits = { ...LABEL_BUDGET }, private readonly parent?: RequestBudget, private readonly beforeRequest?: () => void) {
    for (const [key, value] of Object.entries(limits)) assert(value === null || Number.isFinite(value) && value > 0, `Invalid budget ${key}`);
    for (const key of ['maxRequests', 'maxInputTokens', 'maxOutputTokens', 'maxTotalTokens', 'timeoutMs'] as const)
      assert(limits[key] === null || Number.isSafeInteger(limits[key]), 'Token/request/time limits must be safe integers');
    assert(Number.isSafeInteger(limits.maxOutputTokens) && limits.maxOutputTokens >= 1 && limits.maxOutputTokens <= FLASH_MAX_OUTPUT_TOKENS, 'Output exceeds DeepSeek provider maximum');
    this.deadline = Math.min(limits.timeoutMs === null ? Infinity : Date.now() + limits.timeoutMs, parent?.deadline ?? Infinity);
  }
  /** 数据：实际已计请求与可选上限；算法：为标签等调用方提供剩余量，null不产生额外限制。 */
  get remainingRequests(): number { return localLimit(this.limits.maxRequests) - this.requests; }
  /** 数据：待发送消息的保守 token 上界；算法：发送前同时预留请求、总 tokens 和费用，失败尝试仍计次数。 */
  reserve(inputUpperBound: number, outputLimit = this.limits.maxOutputTokens): (usage?: { inputTokens: number; outputTokens: number }) => ModelUsage {
    assert(Number.isSafeInteger(inputUpperBound) && inputUpperBound >= 0 && Number.isSafeInteger(outputLimit) && outputLimit >= 1, 'Invalid model token reservation');
    const cost = (inputUpperBound * FLASH_PRICE.inputPerMillion + outputLimit * FLASH_PRICE.outputPerMillion) / 1e6;
    const chain: RequestBudget[] = [];
    for (let current: RequestBudget | undefined = this; current; current = current.parent) {
      assert(Date.now() < current.deadline, 'model_time_budget_exhausted');
      assert(inputUpperBound <= localLimit(current.limits.maxInputTokens) && outputLimit <= current.limits.maxOutputTokens, 'model_request_token_limit');
      assert(current.remainingRequests > 0, 'model_request_budget_exhausted');
      assert(current.inputTokens + current.outputTokens + current.reservedTokens + inputUpperBound + outputLimit <= localLimit(current.limits.maxTotalTokens), 'model_token_budget_exhausted');
      assert(current.costUsdUpperBound + current.reservedCost + cost <= localLimit(current.limits.maxCostUsd) + 1e-12, 'model_cost_budget_exhausted');
      chain.push(current);
    }
    for (const current of [...chain].reverse()) current.beforeRequest?.();
    for (const current of chain) { current.requests++; current.reservedTokens += inputUpperBound + outputLimit; current.reservedCost += cost; }
    let settled = false;
    return (usage = { inputTokens: inputUpperBound, outputTokens: outputLimit }) => {
      assert(!settled, 'Model reservation already settled'); settled = true;
      assert(Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0, 'Invalid model usage');
      const actualCost = (usage.inputTokens * FLASH_PRICE.inputPerMillion + usage.outputTokens * FLASH_PRICE.outputPerMillion) / 1e6;
      for (const current of chain) {
        current.reservedTokens -= inputUpperBound + outputLimit; current.reservedCost -= cost;
        current.inputTokens += usage.inputTokens; current.outputTokens += usage.outputTokens; current.costUsdUpperBound += actualCost;
      }
      assert(usage.inputTokens <= inputUpperBound && usage.outputTokens <= outputLimit, 'Provider exceeded reserved token limits');
      return { ...usage, totalTokens: usage.inputTokens + usage.outputTokens, costUsdUpperBound: actualCost };
    };
  }
  /** 数据：当前计量；算法：公开实际请求及保守计费，保留失败尝试的预留用量。 */
  snapshot(): RecordValue {
    return { requests: this.requests, inputTokens: this.inputTokens, outputTokens: this.outputTokens, costUsdUpperBound: this.costUsdUpperBound, reservedTokens: this.reservedTokens, limits: this.limits };
  }
}

/** 数据：HTTP 响应；算法：在读取过程中执行调用方明确设置的字节限制。 */
async function responseText(response: Response, maxBytes: number | null): Promise<string> {
  assert(response.body, 'Empty HTTP body');
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const result = await reader.read(); if (result.done) break;
      bytes += result.value.length; assert(bytes <= localLimit(maxBytes), 'HTTP response exceeds byte limit'); chunks.push(result.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(chunks).toString('utf8');
}
/** 数据：官方模型文档；算法：每批实际读取官方映射，变化或不可确认时拒绝把请求记为 Flash1017。 */
export async function captureFlashModelVersion(fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<ModelVersionEvidence> {
  const signals = [AbortSignal.timeout(15000), ...(signal ? [signal] : [])];
  const response = await fetcher(FLASH_DOCUMENTATION, { signal: AbortSignal.any(signals), redirect: 'error' });
  assert(response.ok, `Model documentation HTTP ${response.status}`);
  const body = await responseText(response, 2_000_000);
  assert(body.includes(FLASH_ALIAS) && body.includes(FLASH_VERSION), 'Flash1017 mapping is unavailable or changed');
  const versions = body.match(/DeepSeek-V\d+(?:\.\d+)?-Flash-\d+/g) ?? [];
  assert(versions.length > 0 && new Set(versions).size === 1 && versions[0] === FLASH_VERSION, 'Ambiguous or changed Flash version mapping');
  return { alias: FLASH_ALIAS, version: FLASH_VERSION, sourceUrl: FLASH_DOCUMENTATION, checkedAt: new Date().toISOString(), documentSha256: hash(body) };
}
/** 数据：服务版本证据；算法：检查版本、来源、时效与文档摘要，不伪称服务端返回了不可变权重。 */
export function validateModelIdentity(identity: ModelIdentity): void {
  const evidence = identity.versionEvidence;
  assert(identity.alias === FLASH_ALIAS && identity.thinking === 'disabled' && evidence.alias === FLASH_ALIAS && evidence.version === FLASH_VERSION, 'Unexpected model configuration');
  assert(evidence.sourceUrl === FLASH_DOCUMENTATION && /^[a-f0-9]{64}$/.test(evidence.documentSha256), 'Invalid version evidence');
  const age = Date.now() - Date.parse(evidence.checkedAt);
  assert(Number.isFinite(age) && age >= -60000 && age <= 86400000, 'Model version mapping is stale');
}

export class DeepSeekJsonClient implements ModelClient {
  readonly identity: ModelIdentity;
  private readonly fetcher: typeof fetch;
  private readonly key: string;
  private readonly endpoint: string;
  private readonly requestModel: string;
  /** 数据：官方版本快照及部署环境密钥；算法：固定便宜 Flash、禁用思考，密钥不进入身份或日志。 */
  constructor(evidence: ModelVersionEvidence, private readonly logger = new my_logger(), options: { fetcher?: typeof fetch; apiKey?: string; baseUrl?: string; model?: string } = {}) {
    const base = new URL(options.baseUrl ?? 'https://api.deepseek.com');
    assert(['http:', 'https:'].includes(base.protocol) && !base.username && !base.password && !base.search && !base.hash, 'Invalid model API base URL');
    this.endpoint = base.href.replace(/\/$/, '') + '/chat/completions';
    this.requestModel = options.model ?? FLASH_ALIAS;
    assert([FLASH_ALIAS, FLASH_VERSION, 'deepseek-v4.1-flash-1017'].includes(this.requestModel), 'Unsupported Flash1017 request model');
    this.identity = { mode: options.fetcher ? 'injected-transport' : 'deepseek-api', alias: FLASH_ALIAS, versionEvidence: evidence, thinking: 'disabled', endpoint: this.endpoint, requestModel: this.requestModel };
    validateModelIdentity(this.identity);
    this.fetcher = options.fetcher ?? fetch; this.key = options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '';
    assert(this.key.trim().length >= 8, 'DEEPSEEK_API_KEY is required');
  }
  /** 数据：独立阶段的 JSON 上下文；算法：复用同一传输，无工具调用时强制 JSON 输出。 */
  async complete(phase: string, system: string, input: unknown, budget: RequestBudget, signal?: AbortSignal): Promise<ModelReply> {
    return this.chat(phase, system, [{ role: 'user', content: stableJson(input) }], [], budget, signal);
  }
  /** 数据：当前 Agent 消息和明确登记的工具；算法：保留官方 tool_calls/tool_call_id 协议，工具由调用方执行。 */
  async chat(phase: string, system: string, history: ModelMessage[], tools: ModelTool[], budget: RequestBudget, signal?: AbortSignal): Promise<ModelTurn> {
    validateModelIdentity(this.identity);
    signal?.throwIfAborted();
    const messages = [{ role: 'system', content: boundedText(system, 'system prompt', 12000) }, ...history];
    const inputUpperBound = Buffer.byteLength(JSON.stringify({ messages, tools })) + 512;
    const settle = budget.reserve(inputUpperBound);
    let completed = false;
    const request = { model: this.requestModel, messages, max_tokens: budget.limits.maxOutputTokens, thinking: { type: 'disabled' },
      ...(tools.length ? { tools } : { response_format: { type: 'json_object' } }), stream: false };
    const requestDigest = hash(stableJson(request));
    this.logger.record('model_request', { phase, requestDigest, model: this.identity, inputUpperBound });
    try {
      const remaining = budget.deadline - Date.now();
      const deadline = deadlineSignal(Number.isFinite(remaining) ? Math.max(1, Math.floor(remaining)) : null, ...(signal ? [signal] : []));
      try {
      const response = await this.fetcher(this.endpoint, { method: 'POST',
        headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
        signal: deadline.signal, redirect: 'error' });
      if (!response.ok) throw new ModelHttpError(response.status);
      const body = record(JSON.parse(await responseText(response, budget.limits.maxTotalTokens === null ? null : Math.max(1_000_000, budget.limits.maxOutputTokens * 16))), 'model response');
      const returnedModel = boundedText(body.model, 'response.model', 128);
      assert([this.requestModel, FLASH_ALIAS, FLASH_VERSION].includes(returnedModel), 'Returned model version changed');
      assert(Array.isArray(body.choices) && body.choices.length === 1, 'Invalid model choices');
      const choice = record(body.choices[0], 'choice');
      const message = record(choice.message, 'message');
      const usageRow = record(body.usage, 'model usage');
      const inputTokens = Number(usageRow.prompt_tokens), outputTokens = Number(usageRow.completion_tokens);
      completed = true;
      const usage = settle({ inputTokens, outputTokens });
      assert(['stop', 'tool_calls'].includes(String(choice.finish_reason)), 'Model response was truncated');
      const toolCalls: ModelToolCall[] = [];
      if (choice.finish_reason === 'tool_calls') {
        assert(tools.length && Array.isArray(message.tool_calls) && message.tool_calls.length > 0, 'Unexpected tool calls');
        for (const raw of message.tool_calls) {
          const call = record(raw, 'tool call'), fn = record(call.function, 'tool function');
          assert(call.type === 'function' && tools.some(tool => tool.function.name === fn.name), 'Unregistered model tool');
          const id = boundedText(call.id, 'tool call ID', 256);
          assert(!toolCalls.some(call => call.id === id), 'Duplicate tool call ID');
          toolCalls.push({ id, type: 'function', function: { name: String(fn.name), arguments: boundedText(fn.arguments, 'tool arguments', 32768) } });
        }
      }
      const content = typeof message.content === 'string' ? message.content : null;
      if (!toolCalls.length) boundedText(content, 'message.content', Number.MAX_SAFE_INTEGER);
      const protocol: ModelMessage = { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
      const reply: ModelTurn = { value: toolCalls.length ? null : JSON.parse(content!), returnedModel, fingerprint: typeof body.system_fingerprint === 'string' ? body.system_fingerprint : null,
        usage, requestDigest, outputDigest: hash(stableJson(protocol)), message: protocol, toolCalls };
      this.logger.record('model_response', { phase, ...reply });
      return reply;
      } finally { deadline.dispose(); }
    } catch (error) {
      if (!completed) settle();
      const message = error instanceof Error ? error.message.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]') : 'Model request failed';
      this.logger.record('model_error', { phase, requestDigest, message });
      if (error instanceof ModelHttpError) throw error;
      throw new Error(message, { cause: error });
    }
  }
}

export class ModelHttpError extends Error {
  /** 数据：真实 HTTP 状态；算法：保留重试判定所需状态，不复制可能包含密钥的响应正文。 */
  constructor(readonly status: number) { super('DeepSeek HTTP ' + status); }
}
/** 数据：失败原因；算法：仅恢复暂时 HTTP/网络故障，格式、引用、额度错误不原样重试。 */
export function transientModelError(error: unknown): boolean {
  return error instanceof ModelHttpError ? error.status === 408 || error.status === 429 || error.status >= 500
    : error instanceof TypeError || error instanceof Error && error.cause instanceof TypeError;
}

/** 数据：有限任务集合和并发上限；算法：最多同时执行指定数量，保留每项成功或失败，不因一项失败丢弃其他结果。 */
export async function boundedMap<T, R>(values: readonly T[], concurrency: number, operation: (value: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  assert(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 2, 'Concurrency must be 1..2');
  const results: PromiseSettledResult<R>[] = new Array(values.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    for (;;) { const index = next++; if (index >= values.length) return;
      try { results[index] = { status: 'fulfilled', value: await operation(values[index]!, index) }; }
      catch (reason) { results[index] = { status: 'rejected', reason }; }
    }
  }));
  return results;
}
/** 数据：重试间隔与同一截止预算；算法：可取消的短退避，重试仍由调用方消耗同一请求预算。 */
export async function backoff(attempt: number, signal?: AbortSignal): Promise<void> {
  await delay(Math.min(1000, 250 * 2 ** attempt), undefined, signal ? { signal } : {});
}
